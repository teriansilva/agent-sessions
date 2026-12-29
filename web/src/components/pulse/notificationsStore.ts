/** The bell's read of `/api/pulse/notifications`, shared (#1736).
 *
 *  It was `NotificationBell`'s local state. The favicon's unread dot needs the same number, and a
 *  second poll of the same endpoint would be a second answer that can disagree with the badge, so
 *  the read lives here once: the bell renders it, `useFavicon` reads `unread` from it.
 *
 *  **One poll for every reader.** The first subscriber starts it (an immediate read, then every
 *  `NOTIFICATIONS_POLL_MS`, plus `ACTION_RESOLVED_EVENT`); the last one to leave stops it and
 *  forgets what was read, so nothing outlives the readers and a later mount starts from empty, as
 *  the bell always did. A read or an action's answer that lands after its poll stopped is dropped
 *  (`mutateNotifications`), so nothing read for one session reaches the next one in the tab.
 *
 *  **It waits for the next change** (#2668 P3). When the server's answer carries a `version`, a
 *  visible tab keeps one waiting read open (`api.notificationsWait`): the server answers as soon as
 *  its store moves, so a new decision reaches the bell in seconds, not at the next minute. The
 *  loop opens `NOTIFICATIONS_WAIT_FIRST_MS` after the read that starts it. Two
 *  waiting reads start at least `NOTIFICATIONS_WAIT_GAP_MS` apart, a failed one backs off
 *  `NOTIFICATIONS_WAIT_RETRY_MS`, and a hidden tab holds no open read: it falls back to the
 *  interval, as does an older server that sends no version.
 *
 *  **Defensive by design**: this is top-bar chrome. A synchronous throw (an older server without
 *  the route, a partial test double) or a failed read keeps what is shown and never takes the app
 *  shell down over a notification count. */
import { useSyncExternalStore } from "react";

import { api } from "../../lib/api";
import { ACTION_RESOLVED_EVENT } from "../../lib/actionEvents";
import { SESSION_LIST_CHANGED_EVENT } from "../../lib/sessionListEvents";
import { reconcileDeviceNotifications } from "../../swPush";
import type { PulseNotification } from "../../types/api";

export const NOTIFICATIONS_POLL_MS = 60_000;
/** Dispatched on `window` when the bell opens: every row on it counts as seen (#2668 P4). */
export const BELL_OPENED_EVENT = "agent-sessions:bell-opened";
/** Asks the bell to open its panel (a toast's "Open bell", #2764). */
export const OPEN_BELL_EVENT = "agent-sessions:open-bell";
/** How long one waiting read asks the server to hold (it caps this itself). */
export const NOTIFICATIONS_WAIT_S = 25;
/** The least time between two waiting reads' starts: a store that keeps changing costs one read
 *  per gap, never a hot loop. */
export const NOTIFICATIONS_WAIT_GAP_MS = 2_000;
/** How long after the read that opens it the waiting loop sends its first waiting read: a page
 *  that is still loading holds no long request (it would keep "network idle" from ever arriving),
 *  and a change landing meanwhile answers that first wait at once. */
export const NOTIFICATIONS_WAIT_FIRST_MS = 5_000;
/** The pause after a failed waiting read. */
export const NOTIFICATIONS_WAIT_RETRY_MS = 10_000;

export interface NotificationsState {
  items: PulseNotification[];
  unread: number;
  /** Recently decided rows, as the SERVER bounds them (#852). */
  settled: PulseNotification[];
  /** Unread escalations whose ledger state could not be established (#852 rule 5). */
  uncertain: number;
  /** A read has succeeded since the poll started: `items` is an answer, not the empty start. */
  loaded: boolean;
  /** The NEWEST read failed (#2146). What is shown is still the last good answer; the bell keeps
   *  drawing it, the Notifications view says it couldn't read and offers Retry. */
  failed: boolean;
}

const EMPTY: NotificationsState = {
  items: [],
  unread: 0,
  settled: [],
  uncertain: 0,
  loaded: false,
  failed: false,
};

/** The fields a server answer carries; a mutation's answer may omit the settled window. */
export interface NotificationsAnswer {
  notifications: PulseNotification[];
  unread: number;
  settled?: PulseNotification[];
  uncertain?: number;
}

let state: NotificationsState = EMPTY;
const listeners = new Set<() => void>();
/** Bumped when the poll stops: a read or an action's answer begun under an older generation is
 *  not applied. */
let gen = 0;
let timer: ReturnType<typeof setInterval> | null = null;
/** Reads are numbered when they START; a completion (success or failure) applies only if no read
 *  that started later has already completed (Hermes 8458). The generation fences sessions; this
 *  fences overlapping reads inside one: an older empty success can never erase a newer failure and
 *  bring the all-clear back, and an older failure never marks a newer success failed. */
let readSeq = 0;
let settledSeq = 0;
/** The newest applied read's `version`; null before one, or from a server that doesn't wait. */
let version: string | null = null;
/** A separate cursor for discovery writes (#2751), never a notification or a row patch. */
let sessionsVersion: string | undefined;
/** The open waiting loop's abort, or null when none runs. */
let waiting: AbortController | null = null;

function emit(): void {
  for (const fn of listeners) fn();
}

/** Apply a server answer. `full` answers (a read, Clear all) replace the settled window too;
 *  the others (mark read, dismiss one) leave it, as the bell always did. */
function apply(r: NotificationsAnswer, full: boolean): void {
  state = full
    ? {
        items: r.notifications,
        unread: r.unread,
        settled: r.settled ?? [],
        uncertain: r.uncertain ?? 0,
        loaded: true,
        failed: false,
      }
    : { ...state, items: r.notifications, unread: r.unread };
  emit();
}

/** A bell action (Clear all, dismiss, mark read) and its answer, applied ONLY to the poll it began
 *  under. An answer landing after the last reader left, or after a newer poll began (the relay
 *  shell signed out and mounted another session in the same tab), is dropped: it belongs to a
 *  session that is gone, and writing it would show that session's notifications to the next one.
 *  A failed request rejects, so the caller keeps what is shown. */
export async function mutateNotifications(
  request: () => Promise<NotificationsAnswer>,
  full: boolean,
): Promise<void> {
  const g = gen;
  const r = await request();
  if (g !== gen || listeners.size === 0) return;
  apply(r, full);
}

/** The app-open retraction (#1086 Phase 4): with the bell's read in hand, close on this device
 *  every notification the server says is still OWED a retraction (`close_tags` is absent when its
 *  store could not be read). Never fatal — this is chrome, and a browser without service workers or
 *  notifications simply has nothing to close. */
function reconcileDevice(closeTags: string[] | undefined) {
  if (!closeTags?.length || typeof navigator === "undefined" || !("serviceWorker" in navigator))
    return;
  navigator.serviceWorker
    .getRegistration()
    .then((reg) => (reg ? reconcileDeviceNotifications(reg, closeTags) : 0))
    .catch(() => undefined);
}

/** First supported read establishes a baseline. A restart or another web process can answer
 *  with an older cursor: retain the high-water mark to avoid waking on every process switch. */
function observeSessions(next?: string): void {
  if (typeof next !== "string" || !/^[0-9a-f]{16}$/.test(next)) return;
  const previous = sessionsVersion;
  if (previous && next <= previous) return;
  sessionsVersion = next;
  if (previous && !tabHidden()) window.dispatchEvent(new Event(SESSION_LIST_CHANGED_EVENT));
}

/** Read once; `wait` makes it a waiting read. Resolves `true` when the server answered (applied or
 *  dropped as stale), `false` when it failed or was aborted; never rejects. */
function read(poll: boolean, wait?: { since: string; signal: AbortSignal }): Promise<boolean> {
  const g = gen;
  const mine = ++readSeq;
  /** Whether this completion is still the newest: claims the slot when it is. */
  const newest = () => {
    if (g !== gen || listeners.size === 0 || mine <= settledSeq) return false;
    settledSeq = mine;
    return true;
  };
  return Promise.resolve()
    .then(() =>
      wait
        ? api.notificationsWait(wait.since, NOTIFICATIONS_WAIT_S, wait.signal, sessionsVersion)
        : api.notifications(),
    )
    .then(
      (r) => {
        if (wait?.signal.aborted || !newest()) return true;
        apply(r, true);
        if (g !== gen) return true; // applying the answer may have unmounted the final reader
        version = typeof r.version === "string" && r.version ? r.version : null;
        observeSessions(r.sessions_version);
        if (poll) reconcileDevice(r.close_tags);
        keepWaiting();
        return true;
      },
      () => {
        // A waiting read cut short (the tab hid, the last reader left) is no failure.
        if (wait?.signal.aborted) return false;
        // Keep what is shown; only say the newest read failed (#2146).
        if (!newest() || state.failed) return false;
        state = { ...state, failed: true };
        emit();
        return false;
      },
    )
    .catch(() => false);
}

/** Read now (the bell opening, Clear settled). Resolves when the answer is applied or dropped;
 *  never rejects. */
export async function refreshNotifications(): Promise<void> {
  await read(false);
}

/** A poll: the first subscriber, `ACTION_RESOLVED_EVENT`, a tab coming back into view. */
const tick = () => void read(true);
/** The interval: only while no waiting read is open, which already answers sooner. */
const intervalTick = () => {
  if (!waiting) tick();
};

const tabHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

/** Wait `ms`, or until `signal` aborts. The abort listener goes either way, so a loop that pauses
 *  for hours on one controller holds one listener, not one per pause. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Open the waiting loop when it should run and doesn't: readers, a visible tab, a version. */
function keepWaiting(): void {
  if (waiting || listeners.size === 0 || version === null || tabHidden()) return;
  const ctl = new AbortController();
  waiting = ctl;
  const g = gen;
  void (async () => {
    await pause(NOTIFICATIONS_WAIT_FIRST_MS, ctl.signal);
    while (!ctl.signal.aborted && g === gen && version !== null) {
      const began = Date.now();
      const ok = await read(true, { since: version, signal: ctl.signal });
      if (ctl.signal.aborted) break;
      const gap = ok ? NOTIFICATIONS_WAIT_GAP_MS : NOTIFICATIONS_WAIT_RETRY_MS;
      await pause(Math.max(0, gap - (Date.now() - began)), ctl.signal);
    }
    if (waiting === ctl) waiting = null;
  })();
}

function stopWaiting(): void {
  waiting?.abort();
  waiting = null;
}

/** A hidden tab holds no open read; coming back reads at once, then waits again. */
function onVisibility(): void {
  if (tabHidden()) stopWaiting();
  else tick();
}

function start(): void {
  tick();
  timer = setInterval(intervalTick, NOTIFICATIONS_POLL_MS);
  // Resolving an action retires its alert server-side, but the badge would keep counting it until
  // the next poll — up to a minute, on the screen where the operator just decided it.
  window.addEventListener(ACTION_RESOLVED_EVENT, tick);
  document.addEventListener("visibilitychange", onVisibility);
}

function stop(): void {
  gen += 1;
  if (timer !== null) clearInterval(timer);
  timer = null;
  stopWaiting();
  version = null;
  sessionsVersion = undefined;
  window.removeEventListener(ACTION_RESOLVED_EVENT, tick);
  document.removeEventListener("visibilitychange", onVisibility);
  state = EMPTY;
}

export function subscribeNotifications(fn: () => void): () => void {
  listeners.add(fn);
  if (listeners.size === 1) start();
  return () => {
    if (!listeners.delete(fn)) return;
    if (listeners.size === 0) stop();
  };
}

export function getNotifications(): NotificationsState {
  return state;
}

export function useNotifications(): NotificationsState {
  return useSyncExternalStore(subscribeNotifications, getNotifications, getNotifications);
}

/** Whether the bell has anything unread — the favicon's half of the unread dot. */
export function useNotificationsUnread(): boolean {
  return useSyncExternalStore(
    subscribeNotifications,
    () => state.unread > 0,
    () => false,
  );
}
