// How one agent's usage reads on screen (#839).
//
// Pure, and separate from the panel, because the interesting decisions here are not rendering
// ones: what a percentage MEANS differs per source, and a number whose meaning is wrong is worse
// than no number. Keeping them out of the component is what makes them testable.

import type { AgentUsageRow } from "../types/api";
import { t as tr } from "./i18n/runtime";

/** Compact token count: 9.6M, 104M, 723k. Tokens run to nine figures, and a raw
 *  `104391103` in a table cell is unreadable at a glance. */
export function shortTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  const scaled = (v: number, unit: string) =>
    `${v.toFixed(v < 10 ? 1 : 0).replace(/\.0$/, "")}${unit}`;
  if (n >= 1e9) return scaled(n / 1e9, "B");
  if (n >= 1e6) return scaled(n / 1e6, "M");
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(Math.round(n));
}

/** The tokens a limit is compared against: input + output, cache reads excluded.
 *  Mirrors `agent_usage.billable` server-side — the panel must not show one total while the
 *  threshold tests another. */
export function billable(row: AgentUsageRow): number {
  if (row.source === "manual") return row.manual_used || 0;
  const t = row.tokens;
  if (!t) return 0;
  return (t.in || 0) + (t.out || 0);
}

/** The window a `plan` row is actually judged on: the one nearest its limit. A session at 5%
 *  while the week sits at 96% is not at 5%. */
export function worstWindow(row: AgentUsageRow) {
  const ws = row.windows || [];
  if (!ws.length) return null;
  return ws.reduce((a, b) => (b.used_pct > a.used_pct ? b : a));
}

export type UsageTone = "ok" | "warn" | "over" | "none";

/** The row's status colour, which is load-bearing here and not decoration: it is the only
 *  thing that distinguishes "you have room" from "you are about to be cut off" at a glance.
 *  `none` is its own tone, never a green zero — an agent nobody has measured has not "used 0%". */
export function tone(pct: number | null, threshold: number): UsageTone {
  if (pct === null || !Number.isFinite(pct)) return "none";
  if (pct >= 100) return "over";
  if (pct >= threshold) return "warn";
  return "ok";
}

/** One line of plain English under the meter. Says which SOURCE the number came from, always:
 *  a manual counter the operator typed and a quota the agent reported are not the same claim,
 *  and a UI that renders them identically is lying by omission. */
export function usageCaption(row: AgentUsageRow): string {
  switch (row.source) {
    case "plan": {
      const w = worstWindow(row);
      if (!w) return tr("usage.caption.reported");
      const parts = [w.label];
      if (w.resets_at)
        parts.push(
          tr("usage.caption.resets", {
            when: new Date(w.resets_at * 1000).toLocaleString(undefined, {
              month: "short",
              day: "numeric",
              hour: "numeric",
              minute: "2-digit",
            }),
          }),
        );
      if (row.plan) parts.push(tr("usage.caption.plan", { plan: row.plan }));
      return parts.join(" · ");
    }
    case "tokens": {
      const used = shortTokens(billable(row));
      const parts = [
        row.limit_tokens
          ? tr("usage.caption.usedOf", { used, limit: shortTokens(row.limit_tokens) })
          : tr("usage.caption.used", { used }),
      ];
      if (row.window_days) parts.push(tr("usage.caption.lastDays", { days: String(row.window_days) }));
      if (!row.limit_tokens) parts.push(tr("usage.caption.setLimit"));
      return parts.join(" · ");
    }
    case "manual": {
      const used = shortTokens(row.manual_used || 0);
      return [
        row.limit_tokens
          ? tr("usage.caption.usedOf", { used, limit: shortTokens(row.limit_tokens) })
          : tr("usage.caption.used", { used }),
        tr("usage.caption.countedByYou"),
      ].join(" · ");
    }
    default:
      return tr("usage.caption.none");
  }
}

/** Why a figure is not current, or "" when it is. Kept distinct from an outright failure: a
 *  stale number is still a number, and blanking the panel because one probe timed out would
 *  throw away the last thing we know. */
export function stalenessNote(
  row: AgentUsageRow,
  now: number = Date.now() / 1000,
): string {
  if (row.source === "none" || row.source === "manual") return "";
  if (!row.at) return tr("usage.stale.notAsked");
  const mins = Math.max(0, Math.round((now - row.at) / 60));
  const age =
    mins < 60
      ? tr("usage.stale.minutesAgo", { n: String(mins) })
      : tr("usage.stale.hoursAgo", { n: String(Math.round(mins / 60)) });
  if (row.error) return tr("usage.stale.lastGood", { age, error: row.error });
  return row.stale ? `${age}` : "";
}

/** Whether the dashboard's quota tile lists this row at all. Only a quota that was READ and is
 *  current: an agent the operator never configured (`none`, or a count with no limit), one the
 *  vendor refuses, and one whose figures have gone stale because reading keeps failing are left
 *  out rather than drawn as a placeholder. Settings → Agents still lists every agent —
 *  that is where one gets configured. */
export function quotaReadable(row: AgentUsageRow): boolean {
  if (row.access?.state === "denied" || row.stale) return false;
  switch (row.source) {
    case "plan":
      return worstWindow(row) !== null;
    case "tokens":
      return row.limit_tokens > 0 && Boolean(row.tokens);
    case "manual":
      return row.limit_tokens > 0;
    default:
      return false;
  }
}

/** Who a row's figures belong to, in one short phrase (#2331): the vendor's email for the login
 *  when it reports one, else the operator's label. "" for a row without an account — an older
 *  server, or an agent with no login to name — so a caller can leave the slot out. */
export function accountName(row: AgentUsageRow): string {
  const a = row.account;
  if (!a) return "";
  return a.email || a.label || "";
}

/** Whether naming the account adds anything: an agent that holds several accounts always names
 *  it; one on its only login names it when the vendor said who that is. */
export function showsAccount(row: AgentUsageRow): boolean {
  return Boolean(row.account && (row.account.id !== "default" || row.account.email));
}

/** The plan windows other than the one the row is judged on, for an "also:" line. */
export function otherWindows(row: AgentUsageRow) {
  const worst = worstWindow(row);
  return (row.windows || []).filter((w) => w !== worst);
}

/** A reset time as the settings rows say it: weekday and time, the viewer's zone. */
export function resetText(epoch: number | null): string {
  if (!epoch) return "";
  return new Date(epoch * 1000).toLocaleString(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** The window that runs out first (#2331): the forecast's window when it says one runs out before
 *  its reset (or already has), otherwise the fullest. */
export function firstToRunOut(row: AgentUsageRow): string | null {
  const f = row.forecast;
  if (f && f.window && (f.state === "out" || f.state === "exhausts")) return f.window;
  return worstWindow(row)?.label ?? null;
}
