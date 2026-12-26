import { Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useConfig, useConfigRefresh } from "../app/config";
import { api, ApiError } from "../lib/api";
import { rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import type { AutoSortConfig, AutoSortReport } from "../types/api";
import styles from "./Settings.module.css";
import { promptPath } from "./settingsTabs";

const FALLBACK: AutoSortConfig = {
  enabled: false,
  interval_minutes: 30,
  confidence_min: 0.7,
  max_per_pass: 8,
  configured: false,
};

// Mirror the server bounds (prefs.AUTO_SORT_*) so an out-of-range entry reverts client-side.
const CONFIDENCE_LO = 0.5;
const CONFIDENCE_HI = 0.95;
const PER_PASS_LO = 1;
const PER_PASS_HI = 50;

/** AI auto-sort settings (#424 Phase 6; tunables #459). Opt-in: when enabled, a background
 *  loop (and the on-demand button here) assigns UNASSIGNED sessions to existing projects,
 *  reusing the AI endpoint configured above. The confidence floor, classifier prompt, and
 *  per-run cap are operator-settable here; a run that assigns nothing reports its near-misses
 *  so the threshold is an informed choice. Off by default; never touches a manually-assigned
 *  session; only assigns when the classifier clears the floor. */
export function AutoSortSettings() {
  const t = useT();
  const cfgBlock = useConfig()?.auto_sort;
  // Refetched after every save (#956): with one page per section, a remount on navigation is
  // routine, and a remount on a stale context shows pre-save values — the #667 failure mode.
  const refreshConfig = useConfigRefresh();
  // Rides on the in-app prompt link so the #155 "Back to sessions" target survives the hop.
  const location = useLocation();
  const [block, setBlock] = useState<AutoSortConfig>(cfgBlock ?? FALLBACK);
  // Reflect the config load (it can land after mount) exactly once per change.
  const [synced, setSynced] = useState(cfgBlock);
  if (cfgBlock !== synced) {
    setSynced(cfgBlock);
    if (cfgBlock) setBlock(cfgBlock);
  }

  const [intervalDraft, setIntervalDraft] = useState(
    String(block.interval_minutes),
  );
  const [confidenceDraft, setConfidenceDraft] = useState(
    block.confidence_min.toFixed(2),
  );
  const [perPassDraft, setPerPassDraft] = useState(String(block.max_per_pass));
  const [seeded, setSeeded] = useState(block);
  if (seeded !== block) {
    setSeeded(block);
    setIntervalDraft(String(block.interval_minutes));
    setConfidenceDraft(block.confidence_min.toFixed(2));
    setPerPassDraft(String(block.max_per_pass));
  }

  // Project id → name, so a near-miss reads "superstatus 0.62", not a raw entity id. Loaded
  // once; falls back to the id if a project isn't in the map (e.g. archived between runs).
  const [projNames, setProjNames] = useState<Record<string, string>>({});
  useEffect(() => {
    let alive = true;
    api
      .projectEntities()
      .then((d) => {
        if (alive)
          setProjNames(
            Object.fromEntries(d.projects.map((p) => [p.id, p.name])),
          );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const [error, setError] = useState<Said | null>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<Said | null>(null);
  const [nearMisses, setNearMisses] = useState<
    NonNullable<AutoSortReport["near_misses"]>
  >([]);

  const save = async (partial: Record<string, unknown>) => {
    setError(null);
    try {
      const r = (await api.setPrefs({ auto_sort: partial })) as {
        auto_sort?: AutoSortConfig;
      };
      if (r.auto_sort) {
        setBlock(r.auto_sort);
        refreshConfig();
      }
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 422
          ? keep("aiSettings.autoSort.rejected")
          : keep("aiSettings.autoSort.saveFailed"),
      );
    }
  };

  // Interval bounds mirror the server (5–1440 minutes); out-of-range reverts to the saved value.
  const commitInterval = () => {
    const n = Number(intervalDraft);
    if (!Number.isInteger(n) || n < 5 || n > 1440) {
      setIntervalDraft(String(block.interval_minutes));
      return;
    }
    if (n !== block.interval_minutes) void save({ interval_minutes: n });
  };

  // Confidence floor 0.50–0.95 (2 decimals); out-of-range reverts to the saved value.
  const commitConfidence = () => {
    const n = Number(confidenceDraft);
    if (!Number.isFinite(n) || n < CONFIDENCE_LO || n > CONFIDENCE_HI) {
      setConfidenceDraft(block.confidence_min.toFixed(2));
      return;
    }
    const v = Math.round(n * 100) / 100; // avoid float noise from the 0.05 step
    if (v !== block.confidence_min) void save({ confidence_min: v });
    setConfidenceDraft(v.toFixed(2));
  };

  // Sessions per run 1–50; out-of-range reverts to the saved value.
  const commitPerPass = () => {
    const n = Number(perPassDraft);
    if (!Number.isInteger(n) || n < PER_PASS_LO || n > PER_PASS_HI) {
      setPerPassDraft(String(block.max_per_pass));
      return;
    }
    if (n !== block.max_per_pass) void save({ max_per_pass: n });
  };

  const runNow = async () => {
    if (running) return;
    setRunning(true);
    setError(null);
    setResult(null);
    setNearMisses([]);
    try {
      const rep = await api.autoSortNow();
      setNearMisses(rep.near_misses ?? []);
      if (rep.skipped) {
        setResult(keep("aiSettings.autoSort.skipped", { reason: rep.skipped }));
      } else if (rep.assigned.length > 0) {
        const n = rep.assigned.length;
        setResult(keep("aiSettings.autoSort.assigned", { count: n, n: String(n) }));
      } else {
        const c = rep.candidates;
        setResult(
          c === 0
            ? keep("aiSettings.autoSort.noCandidates")
            : keep("aiSettings.autoSort.noMatches", { count: c, n: String(c) }),
        );
      }
    } catch (e) {
      setError(
        e instanceof ApiError && e.message
          ? e.message
          : keep("aiSettings.autoSort.runFailed"),
      );
    } finally {
      setRunning(false);
    }
  };

  return (
    <section className={styles.section} aria-labelledby="auto-sort-h">
      <h2 id="auto-sort-h">{t("aiSettings.autoSort.title")}</h2>
      <p className={styles.hint}>{t("aiSettings.autoSort.intro")}</p>
      {error && <p className={styles.err}>{said(t, error)}</p>}

      <label className={styles.aiToggle}>
        <input
          type="checkbox"
          checked={block.enabled}
          onChange={(e) => void save({ enabled: e.currentTarget.checked })}
        />
        <span>{t("aiSettings.autoSort.enable")}</span>
      </label>
      {!block.configured && (
        <p className={styles.hint}>{t("aiSettings.autoSort.notConfigured")}</p>
      )}

      <div className={styles.aiField}>
        <label className={styles.aiFieldLabel} htmlFor="auto-sort-interval">
          {t("aiSettings.autoSort.interval")}
        </label>
        <div className={styles.aiIntervalRow}>
          <input
            id="auto-sort-interval"
            className={`${styles.aiInput} ${styles.aiIntervalInput}`}
            type="number"
            min={5}
            max={1440}
            value={intervalDraft}
            onChange={(e) => setIntervalDraft(e.target.value)}
            onBlur={commitInterval}
          />
          <span>{t("aiSettings.autoSort.minutes")}</span>
        </div>
        <p className={styles.hint}>{t("aiSettings.autoSort.intervalHint")}</p>
      </div>

      <div className={styles.aiField}>
        <label className={styles.aiFieldLabel} htmlFor="auto-sort-confidence">
          {t("aiSettings.autoSort.confidence")}
        </label>
        <div className={styles.aiIntervalRow}>
          <input
            id="auto-sort-confidence"
            className={`${styles.aiInput} ${styles.aiIntervalInput}`}
            type="number"
            step={0.05}
            min={CONFIDENCE_LO}
            max={CONFIDENCE_HI}
            value={confidenceDraft}
            onChange={(e) => setConfidenceDraft(e.target.value)}
            onBlur={commitConfidence}
          />
          <span>{t("aiSettings.autoSort.confidenceRange")}</span>
        </div>
        <p className={styles.hint}>{t("aiSettings.autoSort.confidenceHint")}</p>
      </div>

      <div className={styles.aiField}>
        <label className={styles.aiFieldLabel} htmlFor="auto-sort-per-pass">
          {t("aiSettings.autoSort.perPass")}
        </label>
        <div className={styles.aiIntervalRow}>
          <input
            id="auto-sort-per-pass"
            className={`${styles.aiInput} ${styles.aiIntervalInput}`}
            type="number"
            min={PER_PASS_LO}
            max={PER_PASS_HI}
            value={perPassDraft}
            onChange={(e) => setPerPassDraft(e.target.value)}
            onBlur={commitPerPass}
          />
          <span>{t("aiSettings.autoSort.perPassRange")}</span>
        </div>
        <p className={styles.hint}>{t("aiSettings.autoSort.perPassHint")}</p>
      </div>

      <div className={styles.aiField}>
        <p className={styles.hint}>
          {rich(t("aiSettings.autoSort.promptLink"), [
            (s) => (
              <Link
                className={styles.nameLink}
                to={promptPath("auto_sort")}
                state={location.state}
              >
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
          title={
            !block.configured
              ? t("aiSettings.autoSort.needEndpoint")
              : !block.enabled
                ? t("aiSettings.autoSort.needEnable")
                : t("aiSettings.autoSort.runTitle")
          }
        >
          <Sparkles size={14} /> {running ? t("aiSettings.autoSort.running") : t("aiSettings.autoSort.runNow")}
        </button>
        {result && <p className={styles.ok}>{said(t, result)}</p>}
      </div>
      {/* Near-misses are the report's known-project picks that fell below the floor (the
          backend bounds + sorts them), so each resolves to a real project name. */}
      {nearMisses.length > 0 && (
        <p className={styles.hint}>
          {rich(t("aiSettings.autoSort.closest"), [
            (s) => <strong>{s}</strong>,
            () =>
              nearMisses.map((n, i) => (
                <span key={n.id}>
                  {i > 0 ? " · " : ""}
                  {projNames[n.project_id] ?? n.project_id}{" "}
                  {n.confidence.toFixed(2)}
                </span>
              )),
          ])}
        </p>
      )}
    </section>
  );
}
