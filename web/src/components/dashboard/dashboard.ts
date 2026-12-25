// What the dashboard's summary numbers MEAN (#1123). Pure, so the rules are tested without a page.

import { accountName, quotaReadable, showsAccount, worstWindow } from "../../lib/agentUsage";
import { t } from "../../lib/i18n/runtime";
import type {
  AgentUsageRow,
  DashboardBand,
  MissionListRow,
} from "../../types/api";

/** The strip's one quota number: the LOWEST plan quota left, and nothing else.
 *
 *  Only `plan` rows enter it — the agent's own quota, a real percentage with a real reset. A
 *  `tokens` count means nothing without the operator's limit, a `manual` counter is not a
 *  percentage, and `none` is "not measured", never 0 %. So none of those is comparable, and none
 *  may be averaged or ranked against a plan window (review 75977).
 *
 *  Only rows the quota tile lists enter it (`quotaReadable`): a stale or refused quota is left out
 *  of both, so the strip never names an agent the tile below does not show. A figure that is
 *  current but came with a probe error (codex's rollout fallback) still counts, and the summary
 *  carries that. Ties go to the fresher figure. `null` when no agent reports a readable plan
 *  quota: the strip says so rather than inventing a number. */
export interface PlanSummary {
  engine: string;
  /** Whose quota (#2331): the account new sessions start on, "" when there is nothing to name. */
  account: string;
  left: number;
  label: string;
  resets_at: number | null;
  stale: boolean;
  at: number;
}

export function lowestPlanLeft(rows: AgentUsageRow[]): PlanSummary | null {
  let best: PlanSummary | null = null;
  for (const r of rows) {
    if (r.source !== "plan" || !quotaReadable(r)) continue;
    const w = worstWindow(r);
    if (!w || !Number.isFinite(w.used_pct)) continue;
    const cand: PlanSummary = {
      engine: r.engine,
      account: showsAccount(r) ? accountName(r) : "",
      left: Math.max(0, Math.min(100, 100 - w.used_pct)),
      label: w.label,
      resets_at: w.resets_at,
      stale: Boolean(r.stale || r.error),
      at: r.at,
    };
    if (
      best === null ||
      cand.left < best.left ||
      (cand.left === best.left && cand.at > best.at)
    ) {
      best = cand;
    }
  }
  return best;
}

/** Mission states the dashboard calls ACTIVE. `review` is counted apart: it waits on you. */
export const ACTIVE_MISSION_STATES = ["dispatching", "running"] as const;

export function isActiveMission(m: Pick<MissionListRow, "state">): boolean {
  return (ACTIVE_MISSION_STATES as readonly string[]).includes(m.state);
}

export const BAND_LABEL: Record<DashboardBand, string> = {
  get needs_you() {
    return t("dashboard.band.needsYou");
  },
  get in_flight() {
    return t("dashboard.band.inFlight");
  },
  get recently_active() {
    return t("dashboard.band.recentlyActive");
  },
  get idle() {
    return t("dashboard.band.idle");
  },
};

/** When a quota window resets. It is in the FUTURE, which `relTime` cannot say ("just now"). */
export function resetsAt(epoch: number): string {
  return new Date(epoch * 1000).toLocaleString(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** How long until `epoch`, coarsely: a forecast is a pace extrapolated, so minutes would claim
 *  a precision it does not have. */
export function untilText(seconds: number, approx: boolean = true): string {
  const h = seconds / 3600;
  if (h < 1) return t("dashboard.until.underHour");
  if (h < 48)
    return t(approx ? "dashboard.until.hours" : "dashboard.until.hoursExact", {
      n: String(Math.round(h)),
    });
  return t(approx ? "dashboard.until.days" : "dashboard.until.daysExact", {
    n: String(Math.round(h / 24)),
  });
}

export type ForecastTone = "over" | "warn" | "muted";

/** The quota row's forecast line, or null when there is nothing to say. `warn` for a pace that
 *  runs out before the reset (it has NOT happened — degraded, not down), `over` once it has.
 *
 *  A plan forecast judges the window that runs out FIRST, while the row's meter shows the one
 *  nearest its limit (`worstWindow`) — a session at 51 % and a week at 13 % that is running out
 *  faster. So the line always names its window, and when that is not the meter's window it
 *  carries the window's own figure too: a week's forecast under a session meter must not read as
 *  the session's. */
export function forecastLine(
  row: AgentUsageRow,
  now: number = Date.now() / 1000,
): { text: string; tone: ForecastTone } | null {
  const f = row.forecast;
  if (!f) return null;
  const line = forecastText(f, now);
  if (!line || !f.window || f.state === "learning") return line;
  const own = (row.windows || []).find((w) => w.label === f.window);
  const shown = worstWindow(row);
  const prefix =
    own && shown && shown.label !== own.label && Number.isFinite(own.used_pct)
      ? t("dashboard.forecast.windowLeft", {
          window: own.label,
          pct: String(Math.round(Math.max(0, 100 - own.used_pct))),
        })
      : f.window;
  return { ...line, text: t("dashboard.forecast.line", { window: prefix, text: line.text }) };
}

function forecastText(
  f: NonNullable<AgentUsageRow["forecast"]>,
  now: number,
): { text: string; tone: ForecastTone } | null {
  switch (f.state) {
    case "out":
      return {
        text: f.resets_at
          ? t("dashboard.forecast.out", { when: resetsAt(f.resets_at) })
          : t("dashboard.forecast.atLimit"),
        tone: "over",
      };
    case "exhausts": {
      if (!f.runs_out_at) return null;
      const values = {
        until: untilText(f.runs_out_at - now),
        when: resetsAt(f.runs_out_at),
      };
      return {
        text: f.resets_at
          ? t("dashboard.forecast.runsOutBefore", {
              ...values,
              gap: untilText(f.resets_at - f.runs_out_at, false),
            })
          : t("dashboard.forecast.runsOut", values),
        tone: "warn",
      };
    }
    case "ok":
      return {
        text:
          f.pct_at_reset !== null
            ? // USED, said so: the meter and the line's own prefix speak in % left.
              t("dashboard.forecast.onPaceUsed", { pct: String(Math.round(f.pct_at_reset)) })
            : t("dashboard.forecast.onPaceUnder"),
        tone: "muted",
      };
    default:
      return { text: t("dashboard.forecast.learning"), tone: "muted" };
  }
}
