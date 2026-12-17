/** What the arrival toasts show, decided from the bell's own read (#2668 P4). Pure: the host
 *  feeds it the rows and the device's seen set, and records what it says became seen.
 *
 *  **A row becomes seen** when it shows as a toast, is counted in "+N more in the bell", is
 *  counted in the on-open summary, is already read, or the bell opens. Overflow is bell-only and
 *  never queued, so a reload can't replay it. Nothing here touches the bell's unread state. */
import { peerNotice } from "../../lib/federationTogether";
import { formatNumber } from "../../lib/i18n/format";
import type { PulseNotification } from "../../types/api";

/** How long a toast stays when nobody hovers or focuses it. */
export const INFO_MS = 8_000;
export const DECISION_MS = 30_000;
/** Toasts on screen at once; the rest are counted into "+N more in the bell". */
export const MAX_DESKTOP = 2;
export const MAX_PHONE = 1;

/** A row that waits for the operator's decision: a session that needs you, a mission's
 *  escalation, or a paired instance's request this instance may answer. */
export function isDecisionRow(n: PulseNotification): boolean {
  const peer = peerNotice(n);
  return !!n.needs_you || !!n.escalation || (peer?.kind === "remote" && peer.what === "decision");
}

export interface Summary {
  decisions: number;
  updates: number;
}

export interface Plan {
  /** The on-open summary, or null. */
  summary: Summary | null;
  /** The rows to show as toasts, newest first. */
  show: PulseNotification[];
  /** New rows counted into "+N more in the bell" instead. */
  overflow: number;
  /** Every id that is seen from now on. */
  seen: string[];
}

const EMPTY: Plan = { summary: null, show: [], overflow: 0, seen: [] };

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
  if (first) {
    const decisions = unread.filter(isDecisionRow).length;
    return { ...EMPTY, summary: { decisions, updates: unread.length - decisions }, seen: ids };
  }
  const show = unread.slice(0, Math.max(0, free));
  return { summary: null, show, overflow: unread.length - show.length, seen: ids };
}

export function summaryText({ decisions, updates }: Summary): string {
  const parts: string[] = [];
  // "Label: N" rather than a hand-made plural (the #2614 literal ratchet; lib/i18n/format.ts).
  if (decisions) parts.push(`Decisions waiting for you: ${formatNumber(decisions)}`);
  if (updates) parts.push(`Updates: ${formatNumber(updates)}`);
  return parts.join(" · ");
}
