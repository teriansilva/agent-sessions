/** What the arrival toasts show, decided from the bell's own read (#2668 P4). Pure: the host
 *  feeds it the rows and the device's seen set, and records what it says became seen.
 *
 *  **A row becomes seen** when it shows as a toast, is counted in "N more in the bell", is
 *  counted in the on-open summary, is already read, or the bell opens. Overflow is bell-only and
 *  never queued, so a reload can't replay it. Nothing here touches the bell's unread state. */
import { peerNotice } from "../../lib/federationTogether";
import type { NotificationPriority, PulseNotification } from "../../types/api";
import { classOf } from "../pulse/notificationClass";

/** How long a toast stays while the page is visible and nobody hovers or focuses it (#2764). */
export const INFO_MS = 15_000;
export const DECISION_MS = 60_000;
/** Toasts on screen at once; the rest are counted into "N more in the bell". */
export const MAX_DESKTOP = 2;
export const MAX_PHONE = 1;

/** A row that waits for the operator's decision: a session that needs you, a mission's
 *  escalation, or a paired instance's request this instance may answer. */
export function isDecisionRow(n: PulseNotification): boolean {
  const peer = peerNotice(n);
  return !!n.needs_you || !!n.escalation || (peer?.kind === "remote" && peer.what === "decision");
}

/** A row whose toast stays the longer time: a decision, or anything else marked Act now. */
export function staysLonger(n: PulseNotification): boolean {
  return isDecisionRow(n) || classOf(n).priority === "act";
}

/** How many of these rows are at each priority, as the bell counts them (#2745). */
export function countByPriority(rows: readonly PulseNotification[]): Record<NotificationPriority, number> {
  const counts = { act: 0, problem: 0, info: 0 };
  for (const n of rows) counts[classOf(n).priority] += 1;
  return counts;
}

export interface Plan {
  /** The rows the on-open summary counts; none, no summary. */
  summary: string[];
  /** The rows to show as toasts, newest first. */
  show: PulseNotification[];
  /** New rows counted into "N more in the bell" instead. */
  overflow: string[];
  /** Every id that is seen from now on. */
  seen: string[];
}

const EMPTY: Plan = { summary: [], show: [], overflow: [], seen: [] };

/** What one read brings. `first`: the first read since the app opened, which never shows a toast
 *  per row, only the summary. `free`: how many toast slots are open. */
export function planArrivals(
  items: readonly PulseNotification[],
  seen: { has(id: string): boolean },
  first: boolean,
  free: number,
): Plan {
  const fresh = items.filter((n) => !seen.has(n.id));
  if (!fresh.length) return EMPTY;
  const ids = fresh.map((n) => n.id);
  const unread = fresh.filter((n) => !n.read).sort((a, b) => b.ts - a.ts);
  if (!unread.length) return { ...EMPTY, seen: ids };
  if (first) return { ...EMPTY, summary: unread.map((n) => n.id), seen: ids };
  const show = unread.slice(0, Math.max(0, free));
  return { summary: [], show, overflow: unread.slice(show.length).map((n) => n.id), seen: ids };
}
