import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useBrand } from "../app/brand";
import { useConfig, useConfigRefresh } from "../app/config";
import { api, ApiError } from "../lib/api";
import { announceClustersChanged } from "../lib/clusterEvents";
import { relTime } from "../lib/format";
import { rich } from "../lib/i18n/rich";
import { t as tr } from "../lib/i18n/runtime";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import type { ClustersConfig, ClustersList } from "../types/api";
import styles from "./Settings.module.css";
import { promptPath, settingsPath } from "./settingsTabs";

const FALLBACK: ClustersConfig = {
  enabled: true,
  agent_tool: true,
  interval_minutes: 30,
  configured: false,
};

/** The server's set (`prefs.CLUSTERS_INTERVALS`); anything else is refused there. */
const INTERVALS: { value: number; label: string }[] = [
  { value: 15, get label() { return tr("aiSettings.clusters.every15"); } },
  { value: 30, get label() { return tr("aiSettings.clusters.every30"); } },
  { value: 60, get label() { return tr("aiSettings.clusters.everyHour"); } },
  { value: 240, get label() { return tr("aiSettings.clusters.every4h"); } },
];

/** What the status line says about the last sweeps: the newest time, and the first error. */
function sweepSummary(
  list: ClustersList | null,
  t: (id: string, values?: Record<string, unknown>) => string,
): { line: string; error: string | null } {
  if (!list) return { line: "", error: null };
  if (list.unreadable)
    return { line: "", error: t("aiSettings.clusters.unreadable") };
  const sweeps = Object.values(list.sweeps).filter((s) => s != null);
  const last = sweeps.reduce((t, s) => Math.max(t, s.at ?? 0), 0);
  const projects = new Set(list.clusters.map((c) => c.project_id)).size;
  const n = list.clusters.length;
  const parts = [
    last ? t("aiSettings.clusters.lastSweep", { when: relTime(last) }) : t("aiSettings.clusters.noSweep"),
    t("aiSettings.clusters.projects", { count: projects, n: String(projects) }),
    t("aiSettings.clusters.clusters", { count: n, n: String(n) }),
  ];
  return {
    line: parts.join(" · "),
    error: sweeps.find((s) => s.error)?.error ?? null,
  };
}

/** Settings → AI → Session clusters (#1997). HQ groups each project's sessions by topic with the
 *  AI endpoint from Endpoint & model. On by default; the stored clusters are kept while it is
 *  off. "Sessions see their cluster" is read when a session is launched. */
export function ClustersSettings() {
  const t = useT();
  const brand = useBrand();
  const cfgBlock = useConfig()?.clusters;
  const refreshConfig = useConfigRefresh();
  const location = useLocation();
  const [block, setBlock] = useState<ClustersConfig>(cfgBlock ?? FALLBACK);
  const [synced, setSynced] = useState(cfgBlock);
  if (cfgBlock !== synced) {
    setSynced(cfgBlock);
    if (cfgBlock) setBlock(cfgBlock);
  }
  const [error, setError] = useState<Said | null>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<Said | null>(null);
  const [list, setList] = useState<ClustersList | null>(null);
  const [listTick, setListTick] = useState(0);
  useEffect(() => {
    let alive = true;
    api
      .clusters()
      .then((r) => alive && setList(r))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [listTick]);

  const save = async (partial: Partial<ClustersConfig>) => {
    setError(null);
    try {
      const r = (await api.setPrefs({ clusters: partial })) as { clusters?: ClustersConfig };
      if (r.clusters) {
        setBlock(r.clusters);
        refreshConfig();
        // The sidebar's tree, chips and filter follow the switch at once.
        announceClustersChanged();
      }
    } catch {
      setError(keep("aiSettings.clusters.saveFailed"));
    }
  };

  const runNow = async () => {
    if (running) return;
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      const rep = await api.recluster();
      const failed = rep.projects.filter((p) => p.status === "error");
      const regrouped = rep.projects.filter((p) => p.status === "committed").length;
      setResult(
        failed.length
          ? keep("aiSettings.clusters.groupFailed", {
              count: failed.length,
              n: String(failed.length),
              error: failed[0].error ?? keep("aiSettings.clusters.endpointFailed"),
            })
          : rep.deferred
            ? keep("aiSettings.clusters.regroupedDeferred", {
                count: rep.projects.length,
                n: String(rep.projects.length),
                regrouped: String(regrouped),
                deferred: String(rep.deferred),
              })
            : keep("aiSettings.clusters.regrouped", {
                count: rep.projects.length,
                n: String(rep.projects.length),
                regrouped: String(regrouped),
              }),
      );
      announceClustersChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : keep("aiSettings.clusters.runFailed"));
    } finally {
      setRunning(false);
      setListTick((t) => t + 1);
    }
  };

  const status = sweepSummary(list, t);
  const state = !block.enabled
    ? t("aiSettings.clusters.stateOff")
    : block.configured
      ? t("aiSettings.clusters.stateOn")
      : t("aiSettings.clusters.stateWaiting");

  return (
    <section className={styles.section} aria-labelledby="clusters-h">
      <h2 id="clusters-h">{t("aiSettings.clusters.title")}</h2>
      <p className={styles.hint} data-testid="clusters-status">
        {[state, status.line].filter(Boolean).join(" · ")}
      </p>
      <p className={styles.hint}>{t("aiSettings.clusters.intro")}</p>
      {error && (
        <p className={styles.err} role="alert">
          {said(t, error)}
        </p>
      )}
      {status.error && (
        <p className={styles.err} data-testid="clusters-sweep-error">
          {t("aiSettings.clusters.sweepFailed", { error: status.error })}
        </p>
      )}

      <label className={styles.aiToggle}>
        <input
          type="checkbox"
          checked={block.enabled}
          onChange={(e) => void save({ enabled: e.currentTarget.checked })}
        />
        <span>{t("aiSettings.clusters.enable")}</span>
      </label>
      <p className={styles.hint}>{t("aiSettings.clusters.enableHint")}</p>
      {block.enabled && !block.configured && (
        <p className={styles.hint}>
          {rich(t("aiSettings.clusters.needsEndpoint"), [
            (s) => (
              <Link className={styles.nameLink} to={settingsPath("ai-endpoint")} state={location.state}>
                {s}
              </Link>
            ),
          ])}
        </p>
      )}

      <label className={styles.aiToggle}>
        <input
          type="checkbox"
          checked={block.agent_tool}
          disabled={!block.enabled}
          onChange={(e) => void save({ agent_tool: e.currentTarget.checked })}
        />
        <span>{t("aiSettings.clusters.agentTool")}</span>
      </label>
      <p className={styles.hint}>{t("aiSettings.clusters.agentToolHint", { product: brand.name })}</p>

      <div className={styles.aiField}>
        <label className={styles.aiFieldLabel} htmlFor="clusters-interval">
          {t("aiSettings.clusters.interval")}
        </label>
        <div className={styles.aiIntervalRow}>
          <select
            id="clusters-interval"
            className={styles.aiInput}
            value={block.interval_minutes}
            disabled={!block.enabled}
            onChange={(e) => void save({ interval_minutes: Number(e.currentTarget.value) })}
          >
            {INTERVALS.map((i) => (
              <option key={i.value} value={i.value}>
                {i.label}
              </option>
            ))}
          </select>
        </div>
        <p className={styles.hint}>
          {t("aiSettings.clusters.intervalHint")}
        </p>
      </div>

      <div className={styles.aiField}>
        <p className={styles.hint}>
          {rich(t("aiSettings.clusters.promptLink"), [
            (s) => (
              <Link className={styles.nameLink} to={promptPath("session_clusters")} state={location.state}>
                {s}
              </Link>
            ),
          ])}
        </p>
      </div>

      <div className={styles.aiActions}>
        <button
          type="button"
          className={`${styles.secBtn} shine`}
          disabled={!block.enabled || !block.configured || running}
          onClick={() => void runNow()}
        >
          {running ? t("aiSettings.clusters.running") : t("aiSettings.clusters.runNow")}
        </button>
      </div>
      <p className={styles.hint} role="status">
        {said(t, result)}
      </p>
    </section>
  );
}
