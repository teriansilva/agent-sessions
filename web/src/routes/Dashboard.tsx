import { NEW_MISSION_TARGET } from "../components/pulse/hqPlanning";
import { useEffect, useState } from "react";
import {
  ChevronDown,
  Crosshair,
  FolderPlus,
  Plus,
  TerminalSquare,
} from "lucide-react";
import { Link } from "react-router-dom";

import a from "../components/ask/AskConsole.module.css";
import { NeedsYou } from "../components/ask/NeedsYou";
import { NeedsYouDetailsDialog } from "../components/ask/NeedsYouDetailsDialog";
import { RecentWork } from "../components/ask/RecentWork";
import { PrimaryContact } from "../components/hq/PrimaryContact";
import { useNeedsYou } from "../components/ask/useNeedsYou";
import {
  KpiStrip,
  MissionsTile,
  QuotaTile,
  RunningTile,
} from "../components/dashboard/Tiles";
import d from "../components/dashboard/Dashboard.module.css";
import {
  MISSIONS_POLL_MS,
  QUOTA_POLL_MS,
  SESSIONS_POLL_MS,
  readMissions,
  readQuota,
  readSessions,
} from "../components/dashboard/sources";
import { RefreshBar } from "../components/dashboard/RefreshBar";
import { usePolled } from "../components/dashboard/usePolled";
import { useConfig, useConfigRefresh } from "../app/config";
import { Welcome } from "../components/dashboard/Welcome";
import m from "../components/pulse/mission.module.css";
import { AnchoredMenu } from "../components/ui/AnchoredMenu";
import { api } from "../lib/api";
import { useT } from "../lib/i18n/useT";
import type { WizardEntryState } from "../lib/newProject";
import { NEW_PROJECT_PATH, SESSIONS_PATH } from "../lib/routes";
import { coerceRecentWindowDays } from "../lib/recentWindow";
import styles from "./Ask.module.css";

/** The BattleLab dashboard: overview cards, NEEDS YOU, running sessions, missions and quota.
 *  RECENT WORK is opt-in (#1467): opening it mounts and revalidates its retained snapshot; closing
 *  it retires its reads. Session history has one link instead of another list of the same sessions.
 *
 *  **The start page (#1525).** `/` lands here, greeting the operator: "Welcome, Commander." HQ (Ask
 *  until #1525) is the right-hand sidebar the corner icon opens on every route (#1294); here the
 *  primary HQ contact's card opens the same sidebar, and it is all the dashboard holds of it. Its
 *  own HQ button is gone. **New** is the page's primary action and the one way to start work from
 *  here: a session, a mission or a project (#1187's wizard, which comes back here when it is done). */
/** How long a closing Recent work stays mounted: past the longest `--t-base` (180 ms) so the
 *  collapse is drawn with its content, short enough that its reads retire at once. */
const RECENT_COLLAPSE_MS = 240;

export default function Dashboard() {
  const t = useT();
  const cfg = useConfig();
  const refreshConfig = useConfigRefresh();

  // ONE window for Needs you and Recent work: the stored preference, changed in the recap.
  const stored = coerceRecentWindowDays(cfg?.pulse?.window_days);
  const [windowDays, setWindowDays] = useState(stored);
  const [synced, setSynced] = useState(stored);
  if (stored !== synced) {
    setSynced(stored);
    setWindowDays(stored);
  }
  const changeWindow = (d: number) => {
    setWindowDays(d);
    void api
      .setPrefs({ pulse: { window_days: d } })
      .then(() => refreshConfig())
      .catch(() => setWindowDays(stored)); // a refused save must not look saved
  };

  const [engine, setEngine] = useState("");
  const [project, setProject] = useState("");
  const {
    state,
    facets,
    membership,
    refresh,
    refreshing: needsRefreshing,
  } = useNeedsYou(windowDays, engine, project);
  // The row whose details are open, and the agent's report it DISPLAYED (#1882).
  const [details, setDetails] = useState<{ id: string; reportId: string | null } | null>(null);

  // The dashboard's own reads (#1123): each tile loads, fails and retries on its own.
  const [sessions, retrySessions, sessionsRefreshing] = usePolled(
    "sessions",
    readSessions,
    SESSIONS_POLL_MS,
  );
  const [missionsRes, retryMissions, missionsRefreshing] = usePolled(
    "missions",
    readMissions,
    MISSIONS_POLL_MS,
  );
  const [quota, retryQuota, quotaRefreshing] = usePolled(
    "quota",
    readQuota,
    QUOTA_POLL_MS,
  );
  const [recentRefreshing, setRecentRefreshing] = useState(false);
  const [recentOpen, setRecentOpen] = useState(false);
  // Recent work stays mounted while its row shuts (the grid-rows collapse), then unmounts so its
  // reads retire (#1467). Opening mounts it in the same render as the expansion.
  const [recentMounted, setRecentMounted] = useState(false);
  useEffect(() => {
    if (recentOpen || !recentMounted) return;
    const timer = setTimeout(() => setRecentMounted(false), RECENT_COLLAPSE_MS);
    return () => clearTimeout(timer);
  }, [recentOpen, recentMounted]);
  const toggleRecent = () => {
    if (!recentOpen) setRecentMounted(true);
    setRecentOpen(!recentOpen);
  };
  // #1223: the bar runs while any PAINTED source re-reads — a cold source shows its own skeleton,
  // and is not "refreshing" anything. It stays until the last of them settles.
  const revalidating =
    (sessionsRefreshing && sessions.status === "ok") ||
    (missionsRefreshing && missionsRes.status === "ok") ||
    (quotaRefreshing && quota.status === "ok") ||
    // NEEDS YOU keeps its list through a failed read (`error` WITH data), so its gate is "is a
    // list painted", not "was the last read ok" — a Retry over it is a refresh (review 5407).
    (needsRefreshing && state.data !== null) ||
    (recentOpen && recentRefreshing);
  const running = (
    <RunningTile res={sessions} retry={() => void retrySessions()} />
  );
  const missionsTile = (
    <MissionsTile res={missionsRes} retry={() => void retryMissions()} />
  );
  const quotaTile = <QuotaTile res={quota} retry={retryQuota} />;
  const jump = (id: string) => {
    const el = document.getElementById(id);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const recent = (
    <RecentWork
      windowDays={windowDays}
      onWindowDays={changeWindow}
      onRevalidating={setRecentRefreshing}
    />
  );
  const needs = (
    <NeedsYou
      state={state}
      facets={facets}
      engine={engine}
      project={project}
      onEngine={setEngine}
      onProject={setProject}
      onDetails={(id, reportId) => setDetails({ id, reportId: reportId ?? null })}
      onChanged={() => void refresh()}
    />
  );
  // The UNFILTERED count: the KPI strip summarises everything that needs you, never the subset a
  // list filter happens to show (review 5184).
  const count = membership
    ? membership.total
    : state.status === "ok"
      ? (state.data.total_unfiltered ?? state.data.total ?? null)
      : null;

  return (
    <div className={styles.page} data-testid="dashboard-page">
      <div className={`${m.threadCol} ${a.col}`}>
        <RefreshBar active={revalidating} />
        <div className={m.pane} data-testid="dashboard-pane">
          <div className={a.dashboard}>
            {/* #1525: the headline row takes the KPI strip's columns, so the contact card in the
                last one is exactly as wide as the Plan quota tile below it. New sits directly left
                of it, top edges aligned. */}
            <div className={d.top} data-testid="dashboard-top">
            <div className={d.headBlock}>
            <div className={`${styles.kicker} ${d.kicker}`}>{t("dashboard.page.kicker")}</div>
            <Welcome className={`${styles.h1} ${d.welcome}`} />
            <p className={`${styles.sub} ${d.sub}`}>
              {t("dashboard.page.sub")}
            </p>
            </div>
              <div className={d.headActions}>
                {/* New (#1294): a session, a mission or a project. The project entry keeps the
                    wizard's way back here (#1187). Since #1525 it is the page's primary action. */}
                <AnchoredMenu
                  label={t("dashboard.page.new")}
                  trigger={
                    <>
                      <Plus size={14} aria-hidden="true" />
                      <span aria-hidden="true">{t("dashboard.page.new")}</span>
                      <ChevronDown size={14} aria-hidden="true" />
                    </>
                  }
                  triggerClassName={d.newPrimary}
                  triggerTestId="dashboard-new"
                  menuTestId="dashboard-new-menu"
                  focus="first-item"
                  portal
                  classes={{
                    wrap: d.menuWrap,
                    panel: d.menuPanel,
                    items: d.menuItems,
                  }}
                >
                  {(close) => (
                    <>
                      <Link
                        role="menuitem"
                        className={d.menuItem}
                        to={SESSIONS_PATH}
                        onClick={close}
                        data-testid="dashboard-new-session"
                      >
                        <TerminalSquare size={15} aria-hidden="true" /> {t("dashboard.page.newSession")}
                      </Link>
                      <Link
                        role="menuitem"
                        className={d.menuItem}
                        to={NEW_MISSION_TARGET.to}
                        state={NEW_MISSION_TARGET.state}
                        onClick={close}
                        data-testid="dashboard-new-mission"
                      >
                        <Crosshair size={15} aria-hidden="true" /> {t("dashboard.page.newMission")}
                      </Link>
                      <Link
                        role="menuitem"
                        className={d.menuItem}
                        to={NEW_PROJECT_PATH}
                        state={{ from: "dashboard" } satisfies WizardEntryState}
                        onClick={close}
                        data-testid="dashboard-new-project"
                      >
                        <FolderPlus size={15} aria-hidden="true" /> {t("dashboard.page.newProject")}
                      </Link>
                    </>
                  )}
                </AnchoredMenu>
              </div>
              <PrimaryContact className={d.topCard} />
            </div>
            <KpiStrip
              sessions={sessions}
              missions={missionsRes}
              quota={quota}
              needsYou={count}
              // No count once the read settled (failed, or answered without one): "couldn’t read",
              // never an Acquiring that spins for ever.
              needsYouFailed={count === null && state.status !== "loading"}
              onJump={jump}
            />
            <div className={d.cols}>
              <div>
                {needs}
                <button
                  type="button"
                  id="dashboard-recent-toggle"
                  className={d.recentToggle}
                  aria-expanded={recentOpen}
                  aria-controls="dashboard-details-content"
                  onClick={toggleRecent}
                  data-testid="dashboard-details-toggle"
                >
                  {t("dashboard.page.recentWork")}
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
                <div
                  id="dashboard-details-content"
                  role="region"
                  aria-labelledby="dashboard-recent-toggle"
                  className={`${d.recentBody} ${recentOpen ? d.recentBodyOpen : ""}`}
                  inert={!recentOpen}
                >
                  <div className={d.recentInner}>{recentMounted ? recent : null}</div>
                </div>
                <div className={d.history}>
                  <Link
                    className={d.go}
                    to={SESSIONS_PATH}
                    data-testid="dashboard-sessions-history"
                  >
                    {t("dashboard.page.allSessions")}
                  </Link>
                </div>
              </div>
              <div>
                {running}
                {missionsTile}
                {quotaTile}
              </div>
            </div>
          </div>
        </div>
      </div>
      {details ? (
        <NeedsYouDetailsDialog
          key={`${details.id}:${details.reportId ?? ""}`}
          sessionId={details.id}
          shownReportId={details.reportId}
          // Close only THIS dialog: a completion that lands later must never close a newer one.
          onClose={() => setDetails((cur) => (cur === details ? null : cur))}
          onChanged={() => void refresh()}
        />
      ) : null}
    </div>
  );
}
