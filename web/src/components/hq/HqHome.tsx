/** Home's parts (#2850): what HQ's empty thread shows around the composer on `/hq`.
 *
 *  The page is calm on purpose. It holds at most five parts (greeting, composer, what needs you,
 *  suggestions, quota left), each with a row limit, and a part with nothing to say is not drawn.
 *  The composer waits for none of these reads. They are the dashboard's own, retained above the
 *  router (`DashboardRetentionProvider`): no second needs-you list and no vendor is ever asked. */
import { useState } from "react";
import { Link } from "react-router-dom";

import { useConfig } from "../../app/config";
import { quotaReadable, resetText, worstWindow } from "../../lib/agentUsage";
import { useT } from "../../lib/i18n/useT";
import { coerceRecentWindowDays } from "../../lib/recentWindow";
import { DASHBOARD_PATH, hqConversationPath, SESSIONS_PATH } from "../../lib/routes";
import { agentPath, settingsPath } from "../../routes/settingsTabs";
import type { AgentUsageRow, NeedsYouRow } from "../../types/api";
import { NeedsYouDetailsDialog } from "../ask/NeedsYouDetailsDialog";
import { useNeedsYou } from "../ask/useNeedsYou";
import { QUOTA_POLL_MS, readQuota } from "../dashboard/sources";
import { usePolled } from "../dashboard/usePolled";
import { Welcome } from "../dashboard/Welcome";
import { HqPlaceholder, HqPortrait } from "./HqPortrait";
import { useHqTasks } from "./tasks/hqTasksStore";
import { useHqContact } from "./useHqContact";
import h from "./HqHome.module.css";

const NEEDS_SHOWN = 3;
const LOW_PCT = 25;

/** The operator by name, with who answers. The portrait's box is there before the contact is
 *  known, so nothing under it moves. */
export function HqHomeGreeting() {
  const { ready, contact } = useHqContact();
  return (
    <div className={h.hello} data-testid="hq-home-greeting">
      <span className={h.face}>
        {!ready ? null : contact ? (
          <HqPortrait contact={contact} playing className={h.portrait} testId="hq-home-portrait" />
        ) : (
          <HqPlaceholder className={h.portrait} testId="hq-home-portrait" contactId="off" />
        )}
      </span>
      <Welcome className={h.title} />
    </div>
  );
}

/** HQ has no AI model yet, or may not send to it: a designed state, the first thing a fresh
 *  install sees, never an error. */
export function HqHomeSetup({ blocked }: { blocked: boolean }) {
  const t = useT();
  return (
    <div className={h.setup} data-testid="hq-home-setup">
      <p className={h.setupText}>{blocked ? t("hqPage.home.setupBlocked") : t("hqPage.home.setup")}</p>
      <div className={h.setupActs}>
        <Link className={h.primary} to={settingsPath("ai-endpoint")} data-testid="hq-home-setup-hq">
          {t("hqPage.home.setUpHq")}
        </Link>
        <Link className={h.ghost} to={SESSIONS_PATH} data-testid="hq-home-start-session">
          {t("hqPage.home.startSession")}
        </Link>
      </div>
    </div>
  );
}

/** One line of why a session needs you: its report's own words first. Agent text, as text. */
function whyOf(r: NeedsYouRow): string {
  const report = r.action ? null : r.report;
  return report?.question || report?.summary || r.reason || r.action?.rationale || r.summary;
}

/** What needs you: HQ's own open questions, then the dashboard's list. Review opens the details;
 *  nothing is approved from here, where a row is too short to show what would be sent. */
export function HqHomeNeeds() {
  const t = useT();
  const windowDays = coerceRecentWindowDays(useConfig()?.pulse?.window_days);
  const { state, membership, refresh } = useNeedsYou(windowDays, "", "");
  const asks = useHqTasks().list.tasks.filter((x) => x.state === "question");
  const [details, setDetails] = useState<{ id: string; reportId: string | null } | null>(null);

  const rows = state.data?.rows ?? [];
  const sessions = membership?.total ?? state.data?.total_unfiltered ?? rows.length;
  const total = sessions + asks.length;
  const shownAsks = asks.slice(0, NEEDS_SHOWN);
  const shownRows = rows.slice(0, NEEDS_SHOWN - shownAsks.length);
  const failed = state.status === "error";

  return (
    <>
      {total > 0 ? (
        <section className={h.sec} aria-labelledby="hq-home-needs-h" data-testid="hq-home-needs">
          <div className={h.secHead}>
            <h2 id="hq-home-needs-h" className={h.label}>
              {t("hqPage.home.needs", { count: total, n: String(total) })}
            </h2>
            <Link className={h.more} to={DASHBOARD_PATH} data-testid="hq-home-needs-all">
              {t("hqPage.home.seeAll")}
            </Link>
          </div>
          <ul className={h.rows}>
            {shownAsks.map((x) => (
              <li className={h.row} key={`${x.cid}:${x.turn_id}`} data-testid="hq-home-question">
                <span className="hud-led att" aria-hidden="true" />
                <span className={h.text}>
                  {x.conversation || x.question} <span className={h.why}>· {t("hqPage.home.hqAsks")}</span>
                </span>
                <Link className={h.act} to={hqConversationPath(x.cid)}>
                  {t("hqPage.home.answer")}
                </Link>
              </li>
            ))}
            {shownRows.map((r) => {
              const why = whyOf(r);
              return (
                <li className={h.row} key={r.id} data-testid="hq-home-need">
                  <span className="hud-led att" aria-hidden="true" />
                  <span className={h.text}>
                    {r.title || r.id} {why ? <span className={h.why}>· {why}</span> : null}
                  </span>
                  <button
                    type="button"
                    className={h.act}
                    aria-label={t("hqPage.home.reviewNamed", { title: r.title || r.id })}
                    onClick={() =>
                      setDetails({ id: r.id, reportId: r.action ? null : (r.report?.id ?? null) })
                    }
                  >
                    {t("hqPage.home.review")}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {/* A failed read is said, never drawn as "nothing needs you". */}
      {failed ? (
        <p className={h.failed} role="status" data-testid="hq-home-needs-failed">
          {t("hqPage.home.needsFailed")}
          <button type="button" className={h.more} onClick={() => void refresh()}>
            {t("hqPage.home.retry")}
          </button>
        </p>
      ) : null}
      {details ? (
        <NeedsYouDetailsDialog
          key={`${details.id}:${details.reportId ?? ""}`}
          sessionId={details.id}
          shownReportId={details.reportId}
          onClose={() => setDetails((cur) => (cur === details ? null : cur))}
          onChanged={() => void refresh()}
        />
      ) : null}
    </>
  );
}

/** What is left of a row's quota, 0–100, by the dashboard tile's rule; null when it has no share. */
function leftOf(row: AgentUsageRow): number | null {
  const used = row.source === "plan" ? worstWindow(row)?.used_pct : row.used_pct;
  return typeof used === "number" && Number.isFinite(used)
    ? Math.round(Math.min(100, Math.max(0, 100 - used)))
    : null;
}

/** Quota left, one line, from the usage cache. Not drawn while there is nothing readable. */
export function HqHomeQuota() {
  const t = useT();
  const [quota] = usePolled("quota", readQuota, QUOTA_POLL_MS);
  const rows =
    quota.status === "ok"
      ? quota.data.agents.filter(quotaReadable).flatMap((r) => {
          const left = leftOf(r);
          return left === null ? [] : [{ r, left }];
        })
      : [];
  if (rows.length === 0) return null;
  return (
    <ul className={h.quota} aria-label={t("hqPage.home.quota")} data-testid="hq-home-quota">
      {rows.map(({ r, left }) => {
        const low = left < LOW_PCT;
        const resets = low && r.source === "plan" ? resetText(worstWindow(r)?.resets_at ?? null) : "";
        return (
          <li key={r.engine}>
            <Link
              className={`${h.quotaItem} ${low ? h.low : ""}`}
              to={agentPath(r.engine)}
              data-low={low ? "" : undefined}
            >
              {r.engine} <b>{t("hqPage.home.left", { pct: String(left) })}</b>
              {resets ? (
                <span className={h.resets}>· {t("hqPage.home.resets", { when: resets })}</span>
              ) : null}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
