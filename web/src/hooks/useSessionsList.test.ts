import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";
import { api } from "../lib/api";
import { createElement, type ReactNode } from "react";
import { ConfigCtx } from "../app/config";
import { showRoomSessions } from "../lib/showRoomSessions";
import type { AppConfig, Session, SessionsPage } from "../types/api";
import {
  offersOrigin,
  originChoice,
  originQuery,
  scopeOf,
  scopePatch,
  ROOM_BOTS_HIDDEN,
  useSessionsList,
  type Filters,
} from "./useSessionsList";

vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return {
    ...actual,
    api: {
      sessions: vi.fn(),
      archive: vi.fn(),
      unarchive: vi.fn(),
      favorite: vi.fn(),
      unfavorite: vi.fn(),
      setSessionProject: vi.fn(),
      reviewNow: vi.fn(),
      setTag: vi.fn(),
    },
  };
});

const mockSessions = vi.mocked(api.sessions);
const mockArchive = vi.mocked(api.archive);

interface Deferred {
  promise: Promise<SessionsPage>;
  resolve: (v: SessionsPage) => void;
}
function deferred(): Deferred {
  let resolve!: (v: SessionsPage) => void;
  const promise = new Promise<SessionsPage>((r) => (resolve = r));
  return { promise, resolve };
}

function sess(title: string): Session {
  return {
    id: `claude:${title}`,
    engine: "claude",
    uuid: title,
    short_uuid: title,
    cwd: "/x",
    project: "/x",
    last_mtime: 0,
    first_user_message: "",
    title,
    sticky: false,
    archived: false,
  };
}
function pageOf(sessions: Session[]): SessionsPage {
  return {
    sessions,
    next_offset: null,
    total: sessions.length,
    facets: { projects: [], engines: [] },
  };
}

beforeEach(() => {
  mockSessions.mockReset();
  mockArchive.mockReset();
});

// Search debounce (#561): the input debounces by 250 ms; advance past it to flush each query.
const SEARCH_DEBOUNCE_MS = 250;

test("a stale (slower, earlier) filter response cannot overwrite the newer query", async () => {
  const mount = deferred();
  const qa = deferred();
  const qab = deferred();
  mockSessions
    .mockReturnValueOnce(mount.promise) // initial load
    .mockReturnValueOnce(qa.promise) // query "a"
    .mockReturnValueOnce(qab.promise); // query "ab"

  vi.useFakeTimers();
  try {
    const { result } = renderHook(() => useSessionsList());
    await act(async () => {
      mount.resolve(pageOf([]));
    });

    // Two DISTINCT searches, each flushed past the debounce so both actually fetch (the point of
    // this test is the reqId supersession guard, not the debounce collapse — that's tested below).
    await act(async () => {
      result.current.update({ q: "a" });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    });
    await act(async () => {
      result.current.update({ q: "ab" });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    });

    // The NEWER request ("ab") resolves first, then the stale older one ("a").
    await act(async () => {
      qab.resolve(pageOf([sess("AB")]));
    });
    await act(async () => {
      qa.resolve(pageOf([sess("A-stale")]));
    });

    // The stale "a" response must be dropped — state reflects the current "ab" query.
    expect(result.current.sessions.map((s) => s.title)).toEqual(["AB"]);
  } finally {
    vi.useRealTimers();
  }
});

test("a burst of search keystrokes collapses to a single fetch (#561 debounce)", async () => {
  mockSessions.mockResolvedValue(pageOf([]));
  vi.useFakeTimers();
  try {
    const { result } = renderHook(() => useSessionsList());
    // Let the bootstrap fetch settle (one call).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    mockSessions.mockClear();

    // Type five characters faster than the debounce window — no fetch should fire yet.
    for (const q of ["h", "he", "hel", "hell", "hello"]) {
      await act(async () => {
        result.current.update({ q });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS / 5); // 50 ms — inside the window
      });
    }
    expect(mockSessions).not.toHaveBeenCalled(); // still coalescing

    // Once the burst settles past the window, exactly ONE request goes out — for the final value.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    });
    expect(mockSessions).toHaveBeenCalledTimes(1);
    expect(mockSessions.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ q: "hello" }),
    );
  } finally {
    vi.useRealTimers();
  }
});

test("archiving a row in a partially loaded list keeps the next unloaded row reachable", async () => {
  // Server active set is [A, B, C]; page 0 loads [A, B] with next_offset 2.
  mockSessions.mockResolvedValueOnce({
    sessions: [sess("A"), sess("B")],
    next_offset: 2,
    total: 3,
    facets: { projects: [], engines: [] },
  });
  mockArchive.mockResolvedValue({ id: "claude:A", archived: true });

  const { result } = renderHook(() => useSessionsList());
  await waitFor(() =>
    expect(result.current.sessions.map((s) => s.title)).toEqual(["A", "B"]),
  );

  // Archive A → server set becomes [B, C]; row leaves the view, total drops, and the
  // next-page offset must shift from 2 → 1 (C moved down one slot).
  await act(async () => {
    await result.current.setArchived("claude:A", false);
  });
  expect(result.current.sessions.map((s) => s.title)).toEqual(["B"]);
  expect(result.current.total).toBe(2);
  expect(result.current.hasMore).toBe(true);

  // Load more must request offset 1 (not the stale 2) and reach C — never skip it.
  mockSessions.mockResolvedValueOnce({
    sessions: [sess("C")],
    next_offset: null,
    total: 2,
    facets: { projects: [], engines: [] },
  });
  await act(async () => {
    result.current.loadMore();
  });
  await waitFor(() =>
    expect(result.current.sessions.map((s) => s.title)).toEqual(["B", "C"]),
  );
  expect(mockSessions.mock.calls.at(-1)?.[0]).toEqual(
    expect.objectContaining({ offset: 1 }),
  );
});

test("favoriting a row flips sticky and floats it to the top; unfavoriting clears it (#122)", async () => {
  mockSessions.mockResolvedValueOnce(pageOf([sess("A"), sess("B"), sess("C")]));
  vi.mocked(api.favorite).mockResolvedValue({ id: "claude:C", sticky: true });
  vi.mocked(api.unfavorite).mockResolvedValue({
    id: "claude:C",
    sticky: false,
  });

  const { result } = renderHook(() => useSessionsList());
  await waitFor(() =>
    expect(result.current.sessions.map((s) => s.title)).toEqual([
      "A",
      "B",
      "C",
    ]),
  );

  // Favorite C → calls api.favorite, C gets sticky=true and re-sorts to the very top
  // (sticky-first), with the non-sticky rows keeping their relative order (stable sort).
  await act(async () => {
    await result.current.setSticky("claude:C", true);
  });
  expect(api.favorite).toHaveBeenCalledWith("claude:C");
  expect(result.current.sessions.map((s) => s.title)).toEqual(["C", "A", "B"]);
  expect(result.current.sessions.find((s) => s.title === "C")?.sticky).toBe(
    true,
  );

  // Unfavorite C → calls api.unfavorite, flag clears (server reorders by recency on the
  // next poll; the local re-sort just drops the pin).
  await act(async () => {
    await result.current.setSticky("claude:C", false);
  });
  expect(api.unfavorite).toHaveBeenCalledWith("claude:C");
  expect(result.current.sessions.find((s) => s.title === "C")?.sticky).toBe(
    false,
  );
});

test("Load more can interrupt a hinted refresh without losing the change (#2751)", async () => {
  const { SESSION_LIST_CHANGED_EVENT } = await import("../lib/sessionListEvents");
  vi.useFakeTimers();
  try {
    const interrupted = deferred();
    const initial = {
      ...pageOf(Array.from({ length: 20 }, (_, i) => sess(String(i)))), next_offset: 20, total: 40,
    };
    const extra = pageOf(Array.from({ length: 20 }, (_, i) => sess(String(i + 20))));
    mockSessions.mockResolvedValueOnce(initial).mockReturnValueOnce(interrupted.promise)
      .mockResolvedValueOnce(extra).mockResolvedValueOnce(pageOf([sess("newest")]));
    const { result } = renderHook(() => useSessionsList());
    await act(async () => {});
    window.dispatchEvent(new Event(SESSION_LIST_CHANGED_EVENT));
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(mockSessions).toHaveBeenCalledTimes(2);
    await act(async () => result.current.loadMore());
    expect(mockSessions.mock.calls[1][1]?.signal?.aborted).toBe(true);
    await act(async () => interrupted.resolve(initial));
    expect(result.current.sessions).toHaveLength(40);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(mockSessions).toHaveBeenCalledTimes(4);
    expect(mockSessions.mock.calls[3][0]).toMatchObject({ offset: 0, limit: 40 });
    expect(result.current.sessions[0].title).toBe("newest");
  } finally {
    vi.useRealTimers();
  }
});

test("returning during the initial read queues one refresh even without bell support (#2751)", async () => {
  vi.useFakeTimers();
  let hidden = false;
  const visibility = vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  try {
    const first = deferred();
    mockSessions.mockReturnValueOnce(first.promise).mockResolvedValueOnce(pageOf([sess("fresh")]));
    const { result } = renderHook(() => useSessionsList());
    for (hidden of [true, false, true, false]) document.dispatchEvent(new Event("visibilitychange"));
    await act(() => vi.advanceTimersByTimeAsync(16_000));
    expect(mockSessions).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve(pageOf([sess("original")])));
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(mockSessions).toHaveBeenCalledTimes(2);
    expect(result.current.sessions[0].title).toBe("fresh");
  } finally {
    visibility.mockRestore();
    vi.useRealTimers();
  }
});

test("a successful follow-up clears the visible request's load error (#2751)", async () => {
  const { SESSION_LIST_CHANGED_EVENT } = await import("../lib/sessionListEvents");
  vi.useFakeTimers();
  try {
    mockSessions.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(pageOf([sess("fresh")]));
    const { result } = renderHook(() => useSessionsList());
    window.dispatchEvent(new Event(SESSION_LIST_CHANGED_EVENT));
    await act(async () => {});
    expect(result.current.error).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(result.current.sessions[0].title).toBe("fresh");
    expect(result.current.error).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});


test("session hints coalesce and refresh the current filtered list without extra idle polls (#2751)", async () => {
  const { SESSION_LIST_CHANGED_EVENT } = await import("../lib/sessionListEvents");
  const hint = () => window.dispatchEvent(new Event(SESSION_LIST_CHANGED_EVENT));
  vi.useFakeTimers();
  try {
    mockSessions.mockResolvedValue(pageOf([sess("first")]));
    const { result, unmount } = renderHook(() => useSessionsList());
    await act(async () => result.current.update({ projects: ["p-a"], q: "export" }));
    mockSessions.mockClear();
    mockSessions.mockResolvedValueOnce(pageOf([sess("second device")]));
    await act(async () => {
      hint(); hint(); hint();
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(mockSessions).toHaveBeenCalledTimes(1);
    expect(mockSessions.mock.calls[0][0]).toMatchObject({ project: "p-a", q: "export", offset: 0 });
    expect(result.current.sessions[0].title).toBe("second device");
    await act(() => vi.advanceTimersByTimeAsync(14_000));
    expect(mockSessions).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(mockSessions).toHaveBeenCalledTimes(2);
    hint();
    unmount();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockSessions).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

test("hints arriving during bootstrap or Load more wait for the full loaded depth (#2751)", async () => {
  const { SESSION_LIST_CHANGED_EVENT } = await import("../lib/sessionListEvents");
  const hint = () => window.dispatchEvent(new Event(SESSION_LIST_CHANGED_EVENT));
  vi.useFakeTimers();
  try {
    const bootstrap = deferred();
    const more = deferred();
    const initial = {
      ...pageOf(Array.from({ length: 20 }, (_, i) => sess(String(i)))), next_offset: 20, total: 40,
    };
    const extra = pageOf(Array.from({ length: 20 }, (_, i) => sess(String(i + 20))));
    mockSessions.mockReturnValueOnce(bootstrap.promise).mockResolvedValueOnce(initial)
      .mockReturnValueOnce(more.promise).mockResolvedValueOnce(pageOf([sess("newest")]));
    const { result } = renderHook(() => useSessionsList());
    hint();
    await act(async () => bootstrap.resolve(initial));
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(mockSessions).toHaveBeenCalledTimes(2);
    act(() => result.current.loadMore());
    await act(async () => {
      hint(); hint();
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(mockSessions).toHaveBeenCalledTimes(3);
    expect(mockSessions.mock.calls[2][1]?.signal?.aborted).toBe(false);
    await act(async () => more.resolve(extra));
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(mockSessions).toHaveBeenCalledTimes(4);
    expect(mockSessions.mock.calls[3][0]).toMatchObject({ offset: 0, limit: 40 });
    expect(result.current.sessions[0].title).toBe("newest");
    expect(result.current.loading).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("a hint never starts a hidden read or duplicates a newer query (#2751)", async () => {
  const { SESSION_LIST_CHANGED_EVENT } = await import("../lib/sessionListEvents");
  const hint = () => window.dispatchEvent(new Event(SESSION_LIST_CHANGED_EVENT));
  vi.useFakeTimers();
  let hidden = false;
  const visibility = vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  try {
    mockSessions.mockResolvedValue(pageOf([]));
    const { result } = renderHook(() => useSessionsList());
    await act(async () => {});
    hint();
    await act(async () => result.current.update({ tag: "new" }));
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(mockSessions).toHaveBeenCalledTimes(2);
    hint();
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    hint();
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(mockSessions).toHaveBeenCalledTimes(2);
    hidden = false;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(mockSessions).toHaveBeenCalledTimes(3);
  } finally {
    visibility.mockRestore();
    vi.useRealTimers();
  }
});

// ---- #159: live polling + visibility-aware pause + silent failures ----

test("polling refetches from offset 0 every 15s with limit covering the loaded rows (#159)", async () => {
  // Initial page has 2 rows; the next page (loaded via loadMore) brings one more so the
  // refresh must request a limit large enough to cover *all* loaded rows, not just PAGE.
  mockSessions
    .mockResolvedValueOnce({
      sessions: [sess("A"), sess("B")],
      next_offset: 2,
      total: 3,
      facets: { projects: [], engines: [] },
    })
    .mockResolvedValueOnce({
      sessions: [sess("C")],
      next_offset: null,
      total: 3,
      facets: { projects: [], engines: [] },
    });
  vi.useFakeTimers();
  try {
    const { result } = renderHook(() => useSessionsList());
    await vi.waitFor(() =>
      expect(result.current.sessions.map((s) => s.title)).toEqual(["A", "B"]),
    );
    await act(async () => {
      result.current.loadMore();
    });
    await vi.waitFor(() =>
      expect(result.current.sessions.map((s) => s.title)).toEqual([
        "A",
        "B",
        "C",
      ]),
    );

    mockSessions.mockClear();
    mockSessions.mockResolvedValueOnce({
      // Background refresh — same 3 rows, reordered with C first (new activity).
      sessions: [sess("C"), sess("A"), sess("B")],
      next_offset: null,
      total: 3,
      facets: { projects: [], engines: [] },
    });
    // Advance to the next 15s tick.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(mockSessions).toHaveBeenCalledTimes(1);
    const call = mockSessions.mock.calls[0]?.[0] ?? {};
    expect(call.offset).toBe(0);
    // The contract is "limit covers all loaded rows" — never drop loaded pages on refresh.
    expect(call.limit ?? 0).toBeGreaterThanOrEqual(3);
    expect(result.current.sessions.map((s) => s.title)).toEqual([
      "C",
      "A",
      "B",
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test("background poll failure preserves rows and does NOT set the error state (#159)", async () => {
  mockSessions.mockResolvedValueOnce(pageOf([sess("A"), sess("B")]));
  vi.useFakeTimers();
  try {
    const { result } = renderHook(() => useSessionsList());
    await vi.waitFor(() => expect(result.current.sessions).toHaveLength(2));

    mockSessions.mockRejectedValueOnce(new Error("network down"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(result.current.sessions.map((s) => s.title)).toEqual(["A", "B"]); // kept
    expect(result.current.error).toBeNull(); // no UI flicker
    expect(result.current.loading).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("hidden tab pauses polling; becoming visible again triggers an immediate refresh (#159)", async () => {
  mockSessions.mockResolvedValue(pageOf([sess("A")]));
  vi.useFakeTimers();
  let hidden = false;
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
  try {
    renderHook(() => useSessionsList());
    await vi.waitFor(() => expect(mockSessions).toHaveBeenCalledTimes(1));

    // Hide the tab → interval stops; advance time → no extra fetch.
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mockSessions).toHaveBeenCalledTimes(1);

    // Show the tab again → immediate refresh + interval resumes.
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(mockSessions).toHaveBeenCalledTimes(2));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(mockSessions).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

// Hermes review of #168: polling must NOT start until the initial (non-silent) fetch
// settles. Otherwise a silent 15s poll firing while the initial /api/sessions is still
// pending bumps reqId past the visible request — neither completes setLoading(false)
// (gen-mismatch on the old + opts.silent on the new) → loading stuck `true` → "Load
// more" disabled forever / spinner forever.
test("polling does not start until the initial fetch has settled (#168 race)", async () => {
  // Defer the initial fetch indefinitely so the poller's 15s tick would fire before it
  // resolves. With the gate in place, NO silent poll request goes out.
  let resolveInit!: (v: SessionsPage) => void;
  mockSessions.mockReturnValueOnce(
    new Promise<SessionsPage>((res) => {
      resolveInit = res;
    }),
  );
  vi.useFakeTimers();
  try {
    renderHook(() => useSessionsList());
    // The first call is the bootstrap fetch (still pending).
    expect(mockSessions).toHaveBeenCalledTimes(1);

    // Advance well past the polling interval. With the buggy code this would fire a
    // silent poll mid-bootstrap; with the gate it does NOT.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
    });
    expect(mockSessions).toHaveBeenCalledTimes(1);

    // Resolve the bootstrap; polling unblocks. Advancing one tick now produces exactly
    // one extra (silent) fetch.
    mockSessions.mockResolvedValueOnce(pageOf([sess("A")]));
    await act(async () => {
      resolveInit(pageOf([sess("A")]));
      await Promise.resolve(); // flush the bootstrap's `finally`
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(mockSessions).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

// Hermes review of PR #168 (round 2): even with the initialLoaded gate, a silent poll
// firing while a non-silent `loadMore` is in flight still strands `loading=true` — the
// poll bumps reqId, the poll skips setLoading(false) because it's silent, and the older
// loadMore's finally is skipped because its generation is stale. Fix: suppress polling
// while ANY visible request is in flight.
test("polling is suppressed while loadMore is in flight (#168 race round 2)", async () => {
  // Bootstrap returns one page with more available.
  mockSessions.mockResolvedValueOnce({
    sessions: [sess("A")],
    next_offset: 1,
    total: 2,
    facets: { projects: [], engines: [] },
  });
  vi.useFakeTimers();
  try {
    const { result } = renderHook(() => useSessionsList());
    await vi.waitFor(() => expect(result.current.sessions).toHaveLength(1));
    expect(result.current.hasMore).toBe(true);
    expect(result.current.loading).toBe(false);

    // Defer the loadMore so the silent poll can interleave.
    let resolveMore!: (v: SessionsPage) => void;
    mockSessions.mockReturnValueOnce(
      new Promise<SessionsPage>((res) => {
        resolveMore = res;
      }),
    );
    await act(async () => {
      result.current.loadMore();
    });
    expect(result.current.loading).toBe(true); // loadMore is now pending

    // 15s passes — the silent poll WOULD fire here in the buggy version, supersede the
    // loadMore by bumping reqId, and leave loading stuck. With the fix, the poll is
    // skipped (visibleInFlight > 0).
    const callsBefore = mockSessions.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(mockSessions.mock.calls.length).toBe(callsBefore); // no silent poll fired

    // Now resolve the loadMore — loading clears, rows append.
    await act(async () => {
      resolveMore({
        sessions: [sess("B")],
        next_offset: null,
        total: 2,
        facets: { projects: [], engines: [] },
      });
      await Promise.resolve();
    });
    expect(result.current.loading).toBe(false); // NOT stuck true
    expect(result.current.sessions.map((s) => s.title)).toEqual(["A", "B"]);
  } finally {
    vi.useRealTimers();
  }
});

test("setProject writes the assignment and folds the new resolution into the row (#424 Phase 5b)", async () => {
  mockSessions.mockResolvedValue(pageOf([{ ...sess("S"), cwd: "/x" }]));
  vi.mocked(api.setSessionProject).mockResolvedValue({
    id: "claude:S",
    project_id: "p-1",
  });
  const { result } = renderHook(() => useSessionsList());
  await waitFor(() => expect(result.current.sessions).toHaveLength(1));

  // Assign to an entity → PATCH the id, fold the entity ref into the row.
  await act(async () => {
    await result.current.setProject("claude:S", {
      kind: "project",
      id: "p-1",
      name: "SampleProject",
      color: "",
    });
  });
  expect(api.setSessionProject).toHaveBeenCalledWith("claude:S", "p-1");
  expect(result.current.sessions[0].project).toMatchObject({
    kind: "project",
    id: "p-1",
    name: "SampleProject",
  });

  // Unassign → PATCH null, row falls back to the folder keyed by its cwd.
  await act(async () => {
    await result.current.setProject("claude:S", null);
  });
  expect(api.setSessionProject).toHaveBeenLastCalledWith("claude:S", null);
  expect(result.current.sessions[0].project).toMatchObject({
    kind: "folder",
    id: "/x",
  });
});

// ---- #1510: keep session titles ----

test("Review now adopts the server's resolved title verbatim, even an empty one (#1510)", async () => {
  mockSessions.mockResolvedValueOnce(pageOf([sess("Old AI title")]));
  vi.mocked(api.reviewNow).mockResolvedValue({
    id: "claude:Old AI title",
    title: "",
    ai_summary: "s",
    ai_title: "New AI title",
    intervention_required: false,
    intervention_reason: "",
    reviewed_at: 1,
    review_excluded: false,
    ai_recap: "",
    recap_fingerprint: "",
  });
  const { result } = renderHook(() => useSessionsList());
  await waitFor(() => expect(result.current.sessions).toHaveLength(1));
  await act(async () => {
    await result.current.reviewRow("claude:Old AI title");
  });
  expect(result.current.sessions[0].title).toBe("");
});

test("flipping rename_sessions re-reads every loaded row at once; the first config load does not (#1510)", async () => {
  mockSessions.mockResolvedValue(pageOf([sess("A")]));
  let config = { session_review: { rename_sessions: true } } as unknown as AppConfig;
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(ConfigCtx.Provider, { value: config }, children);
  const { rerender } = renderHook(() => useSessionsList(), { wrapper });
  await waitFor(() => expect(mockSessions).toHaveBeenCalledTimes(1));
  rerender();
  expect(mockSessions).toHaveBeenCalledTimes(1);
  config = { session_review: { rename_sessions: false } } as unknown as AppConfig;
  rerender();
  await waitFor(() => expect(mockSessions).toHaveBeenCalledTimes(2));
});

test("a rename_sessions flip during a pending visible read never strands loading (#1510, #168)", async () => {
  // The bootstrap is still in flight when the setting flips: the flip's read supersedes it, so
  // it must be a VISIBLE read that clears `loading` itself — a silent one would leave the list
  // loading forever and Load more disabled.
  let resolveInit!: (v: SessionsPage) => void;
  mockSessions.mockReturnValueOnce(new Promise<SessionsPage>((res) => (resolveInit = res)));
  mockSessions.mockResolvedValue(pageOf([sess("A")]));
  let config = { session_review: { rename_sessions: true } } as unknown as AppConfig;
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(ConfigCtx.Provider, { value: config }, children);
  const { result, rerender } = renderHook(() => useSessionsList(), { wrapper });
  expect(result.current.loading).toBe(true);
  config = { session_review: { rename_sessions: false } } as unknown as AppConfig;
  rerender();
  await waitFor(() => expect(mockSessions).toHaveBeenCalledTimes(2));
  await act(async () => {
    resolveInit(pageOf([sess("stale")]));
  });
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.sessions.map((s) => s.title)).toEqual(["A"]);
});

test("Review now keeps the row's title when the server could not resolve one (#1510)", async () => {
  mockSessions.mockResolvedValueOnce(pageOf([sess("Mine")]));
  vi.mocked(api.reviewNow).mockResolvedValue({
    id: "claude:Mine",
    title: null,
    ai_summary: "s",
    ai_title: "AI",
    intervention_required: false,
    intervention_reason: "",
    reviewed_at: 1,
    review_excluded: false,
    ai_recap: "",
    recap_fingerprint: "",
  });
  const { result } = renderHook(() => useSessionsList());
  await waitFor(() => expect(result.current.sessions).toHaveLength(1));
  await act(async () => {
    await result.current.reviewRow("claude:Mine");
  });
  expect(result.current.sessions[0].title).toBe("Mine");
});

// A change announced from another surface (#2173: the session pane's own menu) lands on the
// list's rows exactly as the row menu's own handlers land theirs.
test("an announced row change patches, re-sorts or drops the row, as the list's own handlers do (#2173)", async () => {
  const { announceSessionRowChanged } = await import("../lib/sessionRowEvents");
  mockSessions.mockResolvedValueOnce({
    sessions: [sess("A"), sess("B")],
    next_offset: 2,
    total: 3,
    facets: { projects: [], engines: [] },
  });
  const { result } = renderHook(() => useSessionsList());
  await waitFor(() =>
    expect(result.current.sessions.map((s) => s.title)).toEqual(["A", "B"]),
  );
  const calls = mockSessions.mock.calls.length;

  // Rename: in place.
  act(() => announceSessionRowChanged("claude:B", { title: "B2" }));
  expect(result.current.sessions.map((s) => s.title)).toEqual(["A", "B2"]);
  // Favorite: the row floats to the top (the server's sticky-first sort).
  act(() => announceSessionRowChanged("claude:B", { sticky: true }));
  expect(result.current.sessions.map((s) => s.title)).toEqual(["B2", "A"]);
  // Archive: the row leaves the active list, and the next page's offset follows it.
  act(() => announceSessionRowChanged("claude:B", { archived: true }));
  expect(result.current.sessions.map((s) => s.title)).toEqual(["A"]);
  expect(result.current.total).toBe(2);
  // A session the list does not carry changes nothing here…
  act(() => announceSessionRowChanged("claude:elsewhere", { title: "x", archived: true }));
  expect(result.current.sessions.map((s) => s.title)).toEqual(["A"]);
  expect(result.current.total).toBe(2);
  // …and none of it cost a request.
  expect(mockSessions.mock.calls.length).toBe(calls);

  mockSessions.mockResolvedValueOnce({
    sessions: [sess("C")],
    next_offset: null,
    total: 2,
    facets: { projects: [], engines: [] },
  });
  await act(async () => {
    result.current.loadMore();
  });
  expect(mockSessions.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ offset: 1 }));
});

test("an announced Unarchive of a session this list does not carry re-reads the list (#2173)", async () => {
  const { announceSessionRowChanged } = await import("../lib/sessionRowEvents");
  mockSessions.mockResolvedValueOnce(pageOf([sess("A")]));
  const { result } = renderHook(() => useSessionsList());
  await waitFor(() => expect(result.current.sessions.map((s) => s.title)).toEqual(["A"]));
  // The pane of an archived session pressed Unarchive: the row now belongs in this (active)
  // list, and there is nothing here to patch.
  mockSessions.mockResolvedValueOnce(pageOf([sess("Z"), sess("A")]));
  await act(async () => {
    announceSessionRowChanged("claude:Z", { archived: false });
  });
  await waitFor(() =>
    expect(result.current.sessions.map((s) => s.title)).toEqual(["Z", "A"]),
  );
  expect(mockSessions.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ offset: 0 }));
});

// ---- Filter by tag (#2338) ----

test("a tag filter goes to the server at once, and its facet reaches the bar (#2338)", async () => {
  mockSessions.mockResolvedValue({
    ...pageOf([sess("A")]),
    facets: { projects: [], engines: [], tags: [{ tag: "bug", key: "bug", count: 1 }] },
  });
  const { result } = renderHook(() => useSessionsList());
  await waitFor(() => expect(result.current.facets.tags).toEqual([{ tag: "bug", key: "bug", count: 1 }]));
  act(() => result.current.update({ tag: "bug" }));
  // A dropdown pick is not debounced like the search box.
  await waitFor(() =>
    expect(mockSessions.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ tag: "bug", offset: 0 }),
    ),
  );
});

test("tagging a row re-reads the list: a patch cannot move the tag facet or filter (#2338)", async () => {
  mockSessions.mockResolvedValueOnce(pageOf([sess("A")]));
  vi.mocked(api.setTag).mockResolvedValueOnce({ id: "claude:A", tag: "bug" });
  const { result } = renderHook(() => useSessionsList());
  await waitFor(() => expect(result.current.sessions.map((s) => s.title)).toEqual(["A"]));
  const calls = mockSessions.mock.calls.length;
  mockSessions.mockResolvedValueOnce({
    ...pageOf([{ ...sess("A"), tag: "bug" }]),
    facets: { projects: [], engines: [], tags: [{ tag: "bug", key: "bug", count: 1 }] },
  });
  await act(async () => {
    await result.current.setTag("claude:A", "bug");
  });
  // The row shows its tag at once (the patch)…
  expect(result.current.sessions[0].tag).toBe("bug");
  // …and the server's answer brings the new option.
  await waitFor(() => expect(result.current.facets.tags).toEqual([{ tag: "bug", key: "bug", count: 1 }]));
  expect(mockSessions.mock.calls.length).toBe(calls + 1);
  expect(mockSessions.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ offset: 0 }));
});

test("a tag save that resolves after the filter changed re-reads the CURRENT filter (#2338 review)", async () => {
  const page = (title: string, tag: string): SessionsPage => ({
    ...pageOf([{ ...sess(title), tag }]),
    facets: {
      projects: [],
      engines: [],
      tags: [
        { tag: "bug", key: "bug", count: 1 },
        { tag: "release", key: "release", count: 1 },
      ],
    },
  });
  // The server answers by the query it was asked: rows for `bug` or for `release`.
  mockSessions.mockImplementation(async (q) =>
    q?.tag === "release" ? page("R", "release") : page("B", "bug"),
  );
  let resolveSave!: (v: { id: string; tag: string }) => void;
  vi.mocked(api.setTag).mockReturnValueOnce(new Promise((r) => (resolveSave = r)));
  const { result } = renderHook(() => useSessionsList());
  act(() => result.current.update({ tag: "bug" }));
  await waitFor(() => expect(result.current.sessions.map((s) => s.title)).toEqual(["B"]));

  // Start a save on the `bug` list, then switch to `release` before the server answers it.
  let save!: Promise<void>;
  act(() => {
    save = result.current.setTag("claude:B", "bug");
  });
  act(() => result.current.update({ tag: "release" }));
  await waitFor(() => expect(result.current.sessions.map((s) => s.title)).toEqual(["R"]));

  await act(async () => {
    resolveSave({ id: "claude:B", tag: "bug" });
    await save;
  });
  // The re-read after the save asks for the filter in force now, and the rows stay in it.
  await waitFor(() =>
    expect(mockSessions.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ tag: "release", offset: 0 }),
    ),
  );
  expect(result.current.filters.tag).toBe("release");
  expect(result.current.sessions.map((s) => s.title)).toEqual(["R"]);
});

test("a tag change announced from the pane re-reads the list too (#2338)", async () => {
  const { announceSessionRowChanged } = await import("../lib/sessionRowEvents");
  mockSessions.mockResolvedValueOnce(pageOf([sess("A")]));
  const { result } = renderHook(() => useSessionsList());
  await waitFor(() => expect(result.current.sessions.map((s) => s.title)).toEqual(["A"]));
  const calls = mockSessions.mock.calls.length;
  mockSessions.mockResolvedValueOnce({
    ...pageOf([{ ...sess("A"), tag: "bug" }]),
    facets: { projects: [], engines: [], tags: [{ tag: "bug", key: "bug", count: 1 }] },
  });
  await act(async () => {
    announceSessionRowChanged("claude:A", { tag: "bug" });
  });
  await waitFor(() => expect(result.current.facets.tags).toEqual([{ tag: "bug", key: "bug", count: 1 }]));
  expect(mockSessions.mock.calls.length).toBe(calls + 1);
});

// ---- the Shared scope (#2198): client-only ----

test("the scope model: three scopes, and Shared leaves the server's flag alone (#2198)", () => {
  const f = (over: Partial<Filters>): Filters => ({ q: "", project: "", engine: "", archived: false, ...over });
  expect(scopeOf(f({}))).toBe("active");
  expect(scopeOf(f({ archived: true }))).toBe("archived");
  expect(scopeOf(f({ shared: true }))).toBe("shared");
  expect(scopeOf(f({ shared: true, archived: true }))).toBe("shared");
  expect(scopePatch("shared")).toEqual({ shared: true });
  expect(scopePatch("active")).toEqual({ shared: false, archived: false });
  expect(scopePatch("archived")).toEqual({ shared: false, archived: true });
});

test("entering Shared, searching it and leaving it sends no /api/sessions request (#2198)", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    mockSessions.mockResolvedValue(pageOf([sess("A")]));
    const { result } = renderHook(() => useSessionsList());
    act(() => result.current.update({ project: "p-1", archived: true }));
    await waitFor(() => expect(mockSessions).toHaveBeenCalledTimes(2));
    const sent = mockSessions.mock.calls[1][0];
    act(() => result.current.update(scopePatch("shared")));
    act(() => result.current.update({ sharedQ: "gpu" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS * 2);
    });
    expect(result.current.filters).toMatchObject({ shared: true, sharedQ: "gpu", archived: true });
    act(() => result.current.update(scopePatch("archived")));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS * 2);
    });
    expect(mockSessions).toHaveBeenCalledTimes(2);
    // The poll in the Shared scope asks exactly what the local scope asked.
    act(() => result.current.update(scopePatch("shared")));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(mockSessions).toHaveBeenCalledTimes(3);
    expect(mockSessions.mock.calls[2][0]).toEqual(sent);
    expect(sent).not.toHaveProperty("shared");
    expect(sent).not.toHaveProperty("sharedQ");
  } finally {
    vi.useRealTimers();
  }
});

test("the list's reset clears the local filters and leaves the Shared search alone (#2198)", async () => {
  mockSessions.mockResolvedValue(pageOf([sess("A")]));
  const { result } = renderHook(() => useSessionsList());
  act(() =>
    result.current.update({ q: "x", project: "p-1", engine: "e", tag: "bug", sharedQ: "gpu" }),
  );
  act(() => result.current.clear());
  expect(result.current.filters).toEqual({
    q: "",
    project: "",
    engine: "",
    mission: "",
    cluster: "",
    // The project/cluster picks (#2438) are local filters too.
    projects: [],
    clusters: [],
    tag: "",
    // Started by (#2437): the reset returns to the default, automation-launched sessions hidden.
    origin: "operator",
    // Rooms (#2527): the agent filter's other three groups are local filters too.
    room: "",
    specialist: "",
    runtime: "",
    archived: false,
    shared: false,
    sharedQ: "gpu",
  });
});

// ---- Started by (#2437) ----

test("the list asks for sessions you started by default; All asks for every session (#2437)", async () => {
  mockSessions.mockResolvedValue({
    ...pageOf([sess("A")]),
    facets: { projects: [], engines: [], origins: { operator: 1, automation: 2 } },
    origin_hidden: { count: 2, needs_you: 1 },
  });
  const { result } = renderHook(() => useSessionsList());
  await waitFor(() =>
    expect(mockSessions.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ origin: "operator", offset: 0 }),
    ),
  );
  await waitFor(() => expect(result.current.originHidden).toEqual({ count: 2, needs_you: 1 }));
  expect(result.current.facets.origins).toEqual({ operator: 1, automation: 2 });

  act(() => result.current.update({ origin: "automation" }));
  await waitFor(() =>
    expect(mockSessions.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ origin: "automation" })),
  );
  act(() => result.current.update({ origin: "all" }));
  await waitFor(() => {
    const last = mockSessions.mock.calls.at(-1)![0]!;
    expect(last.origin).toBeUndefined();
    expect(last.offset).toBe(0);
  });
  // Clear returns to the default, so the automation sessions are hidden again.
  act(() => result.current.clear());
  await waitFor(() =>
    expect(mockSessions.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ origin: "operator" })),
  );
});

test("a state saved without a Started-by choice reads as the default (#2437)", () => {
  const legacy: Filters = { q: "", project: "", engine: "", archived: false };
  expect(originChoice(legacy)).toBe("operator");
  expect(originQuery(legacy)).toBe("operator");
  expect(originQuery({ ...legacy, origin: "all" })).toBeUndefined();
});

test("the control is offered while automations started a session in scope, or off the default (#2437)", () => {
  const f: Filters = { q: "", project: "", engine: "", archived: false };
  expect(offersOrigin(f, { operator: 3, automation: 0 })).toBe(false);
  expect(offersOrigin(f, { operator: 3, automation: 2 })).toBe(true);
  // Unknown counts (the store could not be read): offered only to get back to the default.
  expect(offersOrigin(f, undefined)).toBe(false);
  expect(offersOrigin({ ...f, origin: "automation" }, undefined)).toBe(true);
  expect(offersOrigin({ ...f, origin: "all" }, { operator: 3, automation: 0 })).toBe(true);
});

test("an unreadable room store is said: the empty page is not read as no sessions (#2527)", async () => {
  mockSessions.mockResolvedValue({ ...pageOf([]), room_filter_unavailable: true });
  const { result } = renderHook(() => useSessionsList());
  await waitFor(() => expect(result.current.roomFilterUnavailable).toBe(true));
  mockSessions.mockResolvedValue(pageOf([sess("A")]));
  act(() => result.current.update({ room: "any" }));
  await waitFor(() => expect(result.current.roomFilterUnavailable).toBe(false));
});

test("an unreadable automation store is said, and Shared keeps the Started-by choice (#2437)", async () => {
  mockSessions.mockResolvedValue({ ...pageOf([sess("A")]), origin_filter_unavailable: true });
  const { result } = renderHook(() => useSessionsList());
  await waitFor(() => expect(result.current.originFilterUnavailable).toBe(true));
  expect(result.current.originHidden).toBeNull();
  act(() => result.current.update({ origin: "all" }));
  act(() => result.current.update(scopePatch("shared")));
  act(() => result.current.update(scopePatch("active")));
  expect(result.current.filters.origin).toBe("all");
});

// ---- The project/cluster multiselect (#2438) ----

test("several picks go to the server together; Shared keeps them for Active (#2438)", async () => {
  mockSessions.mockResolvedValue(pageOf([sess("A")]));
  const { result } = renderHook(() => useSessionsList());
  act(() => result.current.update({ projects: ["p-a", "p-b"], clusters: ["tc_0a1b2c3d4e5f"] }));
  await waitFor(() =>
    expect(mockSessions.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ project: ["p-a", "p-b"], cluster: "tc_0a1b2c3d4e5f", offset: 0 }),
    ),
  );
  const calls = mockSessions.mock.calls.length;
  act(() => result.current.update(scopePatch("shared")));
  act(() => result.current.update(scopePatch("active")));
  expect(result.current.filters.projects).toEqual(["p-a", "p-b"]);
  expect(result.current.filters.clusters).toEqual(["tc_0a1b2c3d4e5f"]);
  // Entering and leaving Shared asks the server nothing new.
  expect(mockSessions.mock.calls.length).toBe(calls);
});

test("the list leaves out a room's bots unless a room is picked in the Room filter", async () => {
  mockSessions.mockResolvedValue(pageOf([]));
  const { result } = renderHook(() => useSessionsList());
  await waitFor(() => expect(mockSessions).toHaveBeenCalled());
  expect(mockSessions.mock.calls.at(-1)?.[0]).toMatchObject({ room: ROOM_BOTS_HIDDEN });
  await act(async () => {
    result.current.update({ room: "0123456789abcdef0123456789abcdef" });
  });
  await waitFor(() =>
    expect(mockSessions.mock.calls.at(-1)?.[0]).toMatchObject({ room: "0123456789abcdef0123456789abcdef" }),
  );
});

test("Show its sessions replaces the filters in force with that room", async () => {
  mockSessions.mockResolvedValue(pageOf([]));
  const { result } = renderHook(() => useSessionsList());
  await waitFor(() => expect(mockSessions).toHaveBeenCalled());
  await act(async () => result.current.update({ q: "export", projects: ["p-a"], engine: "codex" }));
  await act(async () => showRoomSessions("r1"));
  await waitFor(() => expect(mockSessions.mock.calls.at(-1)?.[0]).toMatchObject({ room: "r1" }));
  const asked = mockSessions.mock.calls.at(-1)?.[0];
  expect([asked?.q, asked?.project, asked?.engine]).toEqual(["", undefined, undefined]);
  // The room and the agent menu don't clear each other.
  await act(async () => result.current.update({ engine: "claude" }));
  await waitFor(() =>
    expect(mockSessions.mock.calls.at(-1)?.[0]).toMatchObject({ room: "r1", engine: "claude" }),
  );
});

test("a pick and Clear each flush the current search once, even mid-debounce (#2748)", async () => {
  vi.useFakeTimers();
  try {
    mockSessions.mockResolvedValue(pageOf([]));
    const { result } = renderHook(() => useSessionsList());
    await act(async () => {});
    mockSessions.mockClear();
    const update = (patch: Partial<Filters>) => act(async () => result.current.update(patch));
    const requests = () => mockSessions.mock.calls.map(([q]) => [q?.project, q?.q]);
    await update({ q: "  export  " });
    await update({ projects: ["p-a"] });
    expect(requests()).toEqual([["p-a", "export"]]);
    await update({ q: "export " });
    await update({ projects: ["p-a"] });
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(requests()).toEqual([["p-a", "export"]]);

    await update({ q: "draft" });
    await act(async () => result.current.clear());
    expect(requests()).toEqual([["p-a", "export"], [undefined, ""]]);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(mockSessions).toHaveBeenCalledTimes(2);
    // Clear is immediate also when there were no other filters to reset.
    await update({ q: "one" });
    await act(() => vi.advanceTimersByTimeAsync(250));
    await update({ q: "two" });
    await act(async () => result.current.clear());
    expect(requests().slice(2)).toEqual([[undefined, "one"], [undefined, ""]]);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(mockSessions).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});

test("a long poll survives two ticks but a visible filter replaces it and polling resumes (#2748)", async () => {
  vi.useFakeTimers();
  try {
    const slow = deferred();
    const visible = deferred();
    mockSessions.mockResolvedValueOnce(pageOf([sess("initial")]))
      .mockReturnValueOnce(slow.promise)
      .mockReturnValueOnce(visible.promise)
      .mockResolvedValue(pageOf([sess("refreshed")]));
    const { result } = renderHook(() => useSessionsList());
    await act(async () => {});
    await act(() => vi.advanceTimersByTimeAsync(45_000));
    expect(mockSessions).toHaveBeenCalledTimes(2);
    const signal = mockSessions.mock.calls[1][1]?.signal;
    expect(signal?.aborted).toBe(false);
    await act(async () => result.current.update({ projects: ["next"] }));
    expect(signal?.aborted).toBe(true);
    expect(result.current.loading).toBe(true);
    await act(async () => visible.resolve(pageOf([sess("visible")])));
    expect(result.current.loading).toBe(false);
    // The superseded transport ignores abort and stays pending across another tick.
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await act(async () => slow.resolve(pageOf([sess("stale")])));
    expect(mockSessions).toHaveBeenCalledTimes(4);
    expect(result.current.sessions[0].title).toBe("refreshed");
    expect(result.current.error).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("a successful poll recovers from a visible filter failure (#2748)", async () => {
  vi.useFakeTimers();
  try {
    mockSessions.mockResolvedValueOnce(pageOf([sess("other")]))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(pageOf([sess("matched")]));
    const { result } = renderHook(() => useSessionsList());
    await act(async () => {});
    await act(async () => result.current.update({ tag: "release" }));
    expect(result.current.error).toBe("Failed to load sessions.");
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(result.current.sessions.map((s) => s.title)).toEqual(["matched"]);
    expect(result.current.error).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("an aborted visible read cannot mask the next error or strand polling (#2748)", async () => {
  vi.useFakeTimers();
  try {
    const stale = deferred();
    const poll = deferred();
    mockSessions.mockReturnValueOnce(stale.promise)
      .mockRejectedValueOnce(new Error("offline"))
      .mockReturnValueOnce(poll.promise);
    const { result, unmount } = renderHook(() => useSessionsList());
    await act(async () => result.current.update({ tag: "release" }));
    expect(mockSessions.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBe("Failed to load sessions.");
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(mockSessions).toHaveBeenCalledTimes(3);
    const signal = mockSessions.mock.calls[2][1]?.signal;
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      stale.resolve(pageOf([sess("obsolete")]));
      poll.resolve(pageOf([]));
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(mockSessions).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

async function deepSidebar() {
  const inventory = Array.from({ length: 270 }, (_, i) => sess(String(i)));
  mockSessions.mockImplementation(async ({ offset = 0, limit = 20, snapshot } = {}) => {
    if (limit > 200) throw new Error("limit exceeded");
    const rows = inventory.slice(offset, offset + limit);
    return {
      ...pageOf(rows),
      snapshot: snapshot === "new" ? "walk" : snapshot,
      total: inventory.length,
      next_offset: offset + rows.length < inventory.length ? offset + rows.length : null,
    };
  });
  const { result } = renderHook(() => useSessionsList());
  await act(async () => {});
  for (let n = 0; n < 10; n++) await act(async () => result.current.loadMore());
  expect(result.current.sessions).toHaveLength(220);
  mockSessions.mockClear();
  const reads = () => mockSessions.mock.calls.map(([q]) => [q?.offset, q?.limit, q?.snapshot]);
  return { result, inventory, reads };
}

test("poll and visibility refresh the whole loaded range with independent pins (#2752)", async () => {
  vi.useFakeTimers();
  try {
    const { result, inventory, reads } = await deepSidebar();
    inventory.unshift(sess("new"));
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(reads()).toEqual([[0, 200, "new"], [200, 20, "walk"]]);
    expect(result.current.sessions).toEqual(inventory.slice(0, 220));
    inventory.unshift(sess("newer"));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(reads().slice(2)).toEqual([[0, 200, "new"], [200, 20, "walk"]]);
    expect(result.current.sessions).toEqual(inventory.slice(0, 220));
    await act(async () => result.current.loadMore());
    expect(reads().at(-1)).toEqual([220, 20, undefined]);
    expect(result.current.sessions).toEqual(inventory.slice(0, 240));
  } finally {
    vi.useRealTimers();
  }
});

test("a duplicate across pages does not shrink the next stable refresh (#2752)", async () => {
  const { result, inventory, reads } = await deepSidebar();
  const original = inventory[200];
  inventory[200] = inventory[199];
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(result.current.sessions).toHaveLength(219);
  inventory[200] = original;
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(reads().slice(2)).toEqual([[0, 200, "new"], [200, 20, "walk"]]);
  expect(result.current.sessions).toEqual(inventory.slice(0, 220));
});

test("a failed second page keeps the old list and Load more retries reconciliation (#2752)", async () => {
  const { announceSessionMissionChanged } = await import("../lib/missionEvents");
  const { result, inventory, reads } = await deepSidebar();
  const original = result.current.sessions;
  inventory.unshift(sess("recent"));
  mockSessions.mockResolvedValueOnce({
    ...pageOf(inventory.slice(0, 200)), next_offset: 200, snapshot: "held",
  }).mockRejectedValueOnce(new Error("offline"));
  await act(async () => announceSessionMissionChanged("claude:recent", null));
  expect(result.current.sessions).toEqual(original);
  expect(result.current.error).toBeNull();
  expect(result.current.loading).toBe(false);
  mockSessions.mockResolvedValueOnce({
    ...pageOf(inventory.slice(0, 200)), next_offset: 200, snapshot: "retry",
  }).mockRejectedValueOnce(new Error("still offline"));
  await act(async () => result.current.loadMore());
  expect(result.current.sessions).toEqual(original);
  expect(result.current.error).toBeNull();
  expect(result.current.moreError).toBeTruthy();
  expect(result.current.hasMore).toBe(true);
  await act(async () => result.current.loadMore());
  expect(reads()).toEqual([
    [0, 200, "new"], [200, 20, "held"],
    [0, 200, "new"], [200, 40, "retry"],
    [0, 200, "new"], [200, 40, "walk"],
  ]);
  expect(result.current.moreError).toBeNull();
  expect(result.current.sessions).toEqual(inventory.slice(0, 240));
});

test("a deep read outlasting a poll tick cannot request more after a filter change (#2752)", async () => {
  vi.useFakeTimers();
  try {
    const { result, reads, inventory } = await deepSidebar();
    const held = deferred();
    mockSessions.mockReturnValueOnce(held.promise).mockResolvedValueOnce(pageOf([sess("filtered")]));
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(reads()).toEqual([[0, 200, "new"]]);
    await act(async () => result.current.update({ tag: "urgent" }));
    await act(async () => held.resolve({
      ...pageOf(inventory.slice(0, 200)), next_offset: 200, snapshot: "late",
    }));
    expect(reads()).toEqual([[0, 200, "new"], [0, 20, undefined]]);
    expect(result.current.sessions).toEqual([sess("filtered")]);
    expect(result.current.loading).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
