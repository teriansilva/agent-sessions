import { useState } from "react";
import { useBrand } from "../app/brand";
import { useConfig, useConfigRefresh } from "../app/config";
import { api } from "../lib/api";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import styles from "./Settings.module.css";

/** Settings → HQ (#1882): whether sessions BattleLab starts can report to HQ. Off by default (#1882) until #1878 P1b. It
 *  adds the `battlelab_hq` tool to NEW terminal launches and API-session generations (#2459) whose agent loads BattleLab's tools; a
 *  running agent keeps what it was started with. The tool can't act: a report the Commander
 *  needs to answer shows in Needs you, announced like any other. */
export function HqReportsSettings() {
  const t = useT();
  const brand = useBrand();
  const config = useConfig();
  const refresh = useConfigRefresh();
  // What the last save stored, shown until the config it asks for arrives (`AnalyticsCard`'s rule).
  const [override, setOverride] = useState<boolean | null>(null);
  const [seenConfig, setSeenConfig] = useState(config);
  if (config !== seenConfig) {
    setSeenConfig(config);
    if (override !== null) setOverride(null);
  }
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<Said | null>(null);
  const on = override ?? config?.hq_reports ?? false;

  const save = async (value: boolean) => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api.setPrefs({ hq_reports: value });
      setOverride(typeof r.hq_reports === "boolean" ? r.hq_reports : value);
    } catch (e) {
      setErr(e instanceof Error ? e.message : keep("hqSettings.reports.saveFailed"));
    } finally {
      setBusy(false);
      refresh();
    }
  };

  return (
    <section className={styles.section} aria-labelledby="hq-reports-h">
      <h2 id="hq-reports-h">{t("hqSettings.reports.title")}</h2>
      <label className={styles.aiToggle}>
        <input
          type="checkbox"
          checked={on}
          disabled={!config || busy}
          onChange={(e) => void save(e.currentTarget.checked)}
          data-testid="hq-reports-toggle"
        />
        <span>{t("hqSettings.reports.toggle")}</span>
      </label>
      {err && (
        <p className={styles.err} role="alert">
          {said(t, err)}
        </p>
      )}
      <p className={styles.hint}>{t("hqSettings.reports.hint", { product: brand.name })}</p>
      <p className={styles.hint}>{t("hqSettings.reports.applies")}</p>
    </section>
  );
}
