/** The bell's waiting read (#2668 P3): a new decision reaches the bell when the server's store
 *  moves, not at the next minute's poll, and the wait never becomes a hot loop or a leak. */
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api", () => ({
  api: { notifications: vi.fn(), notificationsWait: vi.fn() },
}));

import { api } from "../../lib/api";
import { SESSION_LIST_CHANGED_EVENT } from "../../lib/sessionListEvents";
import type { NotificationList, PulseNotification } from "../../types/api";
import {
  NOTIFICATIONS_POLL_MS,
  NOTIFICATIONS_WAIT_FIRST_MS,
  NOTIFICATIONS_WAIT_GAP_MS,
  NOTIFICATIONS_WAIT_RETRY_MS,
  NOTIFICATIONS_WAIT_S,
  getNotifications,
  refreshNotifications,
  subscribeNotifications,
} from "./notificationsStore";

const row = (title: string) => ({ id: title, title, read: false }) as unknown as PulseNotification;
const answer = (titles: string[], version?: string): NotificationList => ({
  notifications: titles.map(row),
  unread: titles.length,
  ...(version ? { version } : {}),
});

/** A waiting read the test settles by hand, and sees aborted. */
function held() {
  const calls: { since: string; signal: AbortSignal; settle: (r: NotificationList) => void; fail: () => void }[] = [];
  vi.mocked(api.notificationsWait).mockImplementation(
    (since: string, _waitS: number, signal: AbortSignal) =>
      new Promise<NotificationList>((resolve, reject) => {
        calls.push({ since, signal, settle: resolve, fail: () => reject(new Error("502")) });
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
  );
  return calls;
}

let visibility: DocumentVisibilityState = "visible";

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const settle = () => vi.advanceTimersByTimeAsync(0);
/** The first read, then the loop's opening pause. */
const opened = () => vi.advanceTimersByTimeAsync(NOTIFICATIONS_WAIT_FIRST_MS);

test("a server that sends a version is waited on, and its change reaches the bell at once", async () => {
  vi.mocked(api.notifications).mockResolvedValue(answer([], "v1"));
  const waits = held();
  const leave = subscribeNotifications(() => {});
  await settle();
  // A loading page holds no long request: the first wait opens after a pause.
  expect(waits).toHaveLength(0);
  await opened();
  expect(waits).toHaveLength(1);
  expect(waits[0].since).toBe("v1");
  expect(vi.mocked(api.notificationsWait).mock.calls[0][1]).toBe(NOTIFICATIONS_WAIT_S);

  waits[0].settle(answer(["Claude Code asks to use Bash"], "v2"));
  await settle();
  expect(getNotifications().items.map((n) => n.title)).toEqual(["Claude Code asks to use Bash"]);

  // The next wait asks past the NEW version, and not before the gap.
  expect(waits).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(NOTIFICATIONS_WAIT_GAP_MS);
  expect(waits).toHaveLength(2);
  expect(waits[1].since).toBe("v2");
  leave();
});

test("an older server without a version is never waited on; the interval poll carries on", async () => {
  vi.mocked(api.notifications).mockResolvedValue(answer(["a"]));
  held();
  const leave = subscribeNotifications(() => {});
  await settle();
  await vi.advanceTimersByTimeAsync(NOTIFICATIONS_POLL_MS);
  expect(api.notificationsWait).not.toHaveBeenCalled();
  expect(api.notifications).toHaveBeenCalledTimes(2);
  leave();
});

test("while a wait is open, the interval poll doesn't add reads of its own", async () => {
  vi.mocked(api.notifications).mockResolvedValue(answer([], "v1"));
  held();
  const leave = subscribeNotifications(() => {});
  await settle();
  await vi.advanceTimersByTimeAsync(NOTIFICATIONS_POLL_MS * 2);
  expect(api.notifications).toHaveBeenCalledTimes(1);
  leave();
});

test("a store that keeps changing costs one read per gap, never a hot loop", async () => {
  vi.mocked(api.notifications).mockResolvedValue(answer([], "v0"));
  let n = 0;
  vi.mocked(api.notificationsWait).mockImplementation(async () => answer([], `v${++n}`));
  const leave = subscribeNotifications(() => {});
  await opened();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(n).toBeGreaterThanOrEqual(4);
  expect(n).toBeLessThanOrEqual(10_000 / NOTIFICATIONS_WAIT_GAP_MS + 1);
  leave();
});

// Hermes on #2669: every pause hung an abort listener on the loop's one long-lived controller and
// only the abort took it off, so an open tab grew one callback per gap.
test("each pause takes its abort listener off again: an open tab holds at most one", async () => {
  const net = new Map<EventTarget, number>();
  const add = AbortSignal.prototype.addEventListener;
  const remove = AbortSignal.prototype.removeEventListener;
  vi.spyOn(AbortSignal.prototype, "addEventListener").mockImplementation(function (this: AbortSignal, type, fn, opts) {
    if (type === "abort") net.set(this, (net.get(this) ?? 0) + 1);
    return add.call(this, type, fn, opts);
  });
  vi.spyOn(AbortSignal.prototype, "removeEventListener").mockImplementation(function (this: AbortSignal, type, fn, opts) {
    if (type === "abort") net.set(this, (net.get(this) ?? 0) - 1);
    return remove.call(this, type, fn, opts);
  });
  vi.mocked(api.notifications).mockResolvedValue(answer([], "v0"));
  let n = 0;
  vi.mocked(api.notificationsWait).mockImplementation(async () => answer([], `v${++n}`));
  const leave = subscribeNotifications(() => {});
  try {
    await opened();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(n).toBeGreaterThanOrEqual(8);
    expect(Math.max(...net.values())).toBeLessThanOrEqual(1);
  } finally {
    leave();
  }
});

test("a failed wait backs off, keeps the list, and says the read failed", async () => {
  vi.mocked(api.notifications).mockResolvedValue(answer(["a"], "v1"));
  const waits = held();
  const leave = subscribeNotifications(() => {});
  await opened();
  waits[0].fail();
  await settle();
  expect(getNotifications()).toMatchObject({ failed: true, unread: 1 });
  await vi.advanceTimersByTimeAsync(NOTIFICATIONS_WAIT_GAP_MS);
  expect(waits).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(NOTIFICATIONS_WAIT_RETRY_MS);
  expect(waits).toHaveLength(2);
  leave();
});

test("a hidden tab holds no open read; coming back reads at once and waits again", async () => {
  vi.mocked(api.notifications).mockResolvedValue(answer([], "v1"));
  const waits = held();
  const leave = subscribeNotifications(() => {});
  await opened();
  expect(waits).toHaveLength(1);

  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  expect(waits[0].signal.aborted).toBe(true);
  // Cut short is not a failure.
  expect(getNotifications().failed).toBe(false);
  await vi.advanceTimersByTimeAsync(NOTIFICATIONS_WAIT_RETRY_MS * 2);
  expect(waits).toHaveLength(1);

  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  expect(api.notifications).toHaveBeenCalledTimes(2);
  await opened();
  expect(waits).toHaveLength(2);
  leave();
});

test("the last reader leaving aborts the open wait, and a later mount starts afresh", async () => {
  vi.mocked(api.notifications).mockResolvedValue(answer(["a"], "v1"));
  const waits = held();
  const leave = subscribeNotifications(() => {});
  await opened();
  leave();
  expect(waits[0].signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(NOTIFICATIONS_WAIT_RETRY_MS * 2);
  expect(waits).toHaveLength(1);
  expect(getNotifications().items).toEqual([]);

  vi.mocked(api.notifications).mockResolvedValue(answer([], "w1"));
  const again = subscribeNotifications(() => {});
  await opened();
  expect(waits).toHaveLength(2);
  expect(waits[1].since).toBe("w1");
  again();
});

const cursor = (n: number) => n.toString(16).padStart(16, "0");
const hinted = (n: number, version = "bell") => ({
  ...answer(["pending"], version),
  sessions_version: cursor(n),
});

test("sidebar hints share one bell wait and its gap, with an independent baseline (#2751)", async () => {
  vi.mocked(api.notifications).mockResolvedValue(hinted(1));
  const waits = held();
  const wake = vi.fn();
  window.addEventListener(SESSION_LIST_CHANGED_EVENT, wake);
  const leave = subscribeNotifications(() => {});
  try {
    await opened();
    expect(wake).not.toHaveBeenCalled(); // first supported read is only the baseline
    expect(vi.mocked(api.notificationsWait).mock.calls[0][3]).toBe(cursor(1));
    waits[0].settle(hinted(1, "new-bell"));
    await vi.advanceTimersByTimeAsync(NOTIFICATIONS_WAIT_GAP_MS);
    expect(wake).not.toHaveBeenCalled(); // notification-only change
    expect(waits[1].since).toBe("new-bell");
    const bell = getNotifications();
    waits[1].settle(hinted(4, "new-bell"));
    await settle();
    expect(wake).toHaveBeenCalledTimes(1); // several writes, one wake
    expect(wake.mock.calls[0][0]).toBeInstanceOf(Event);
    expect(wake.mock.calls[0][0]).not.toHaveProperty("detail");
    expect(getNotifications()).toEqual(bell);
    expect(waits).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(NOTIFICATIONS_WAIT_GAP_MS);
    expect(vi.mocked(api.notificationsWait).mock.calls[2][3]).toBe(cursor(4));
    waits[2].settle(hinted(0, "new-bell")); // different process or restart
    await vi.advanceTimersByTimeAsync(NOTIFICATIONS_WAIT_GAP_MS);
    expect(vi.mocked(api.notificationsWait).mock.calls[3][3]).toBe(cursor(4));
    waits[3].settle(hinted(4, "new-bell"));
    await settle();
    expect(wake).toHaveBeenCalledTimes(1);
  } finally {
    leave();
    window.removeEventListener(SESSION_LIST_CHANGED_EVENT, wake);
  }
});

test("unsupported, late, hidden and previous-generation answers cannot wake the list", async () => {
  vi.mocked(api.notifications).mockResolvedValue(answer([], "existing-bell"));
  const waits = held();
  const wake = vi.fn();
  window.addEventListener(SESSION_LIST_CHANGED_EVENT, wake);
  let leave = subscribeNotifications(() => {});
  try {
    await opened();
    expect(vi.mocked(api.notificationsWait).mock.calls[0][3]).toBeUndefined();
    waits[0].settle(hinted(2)); // first supported answer after an upgrade
    await vi.advanceTimersByTimeAsync(NOTIFICATIONS_WAIT_GAP_MS);
    vi.mocked(api.notifications).mockResolvedValue(hinted(3));
    await refreshNotifications();
    expect(wake).toHaveBeenCalledTimes(1);
    waits[1].settle(hinted(9)); // superseded by the successful refresh
    await vi.advanceTimersByTimeAsync(NOTIFICATIONS_WAIT_GAP_MS);
    expect(vi.mocked(api.notificationsWait).mock.calls[2][3]).toBe(cursor(3));
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    vi.mocked(api.notifications).mockResolvedValue(hinted(4));
    await refreshNotifications();
    expect(wake).toHaveBeenCalledTimes(1);
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await opened();
    expect(vi.mocked(api.notificationsWait).mock.calls[3][3]).toBe(cursor(4));
    let finish!: (answer: NotificationList) => void;
    vi.mocked(api.notifications).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const old = refreshNotifications();
    await settle();
    leave();
    vi.mocked(api.notifications).mockResolvedValue(hinted(8));
    leave = subscribeNotifications(() => {});
    await settle();
    finish(hinted(9));
    await old;
    expect(wake).toHaveBeenCalledTimes(1);
  } finally {
    leave();
    window.removeEventListener(SESSION_LIST_CHANGED_EVENT, wake);
  }
});

test("a transport that resolves an aborted wait cannot advance the sidebar cursor", async () => {
  vi.mocked(api.notifications).mockResolvedValue(hinted(1));
  let finish!: (answer: NotificationList) => void;
  vi.mocked(api.notificationsWait).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const wake = vi.fn();
  window.addEventListener(SESSION_LIST_CHANGED_EVENT, wake);
  const leave = subscribeNotifications(() => {});
  try {
    await opened();
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(vi.mocked(api.notificationsWait).mock.calls[0][2].aborted).toBe(true);
    finish(hinted(9));
    await settle();
    expect(wake).not.toHaveBeenCalled();
    vi.mocked(api.notifications).mockResolvedValue(hinted(2));
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(wake).toHaveBeenCalledTimes(1);
  } finally {
    leave();
    window.removeEventListener(SESSION_LIST_CHANGED_EVENT, wake);
  }
});
