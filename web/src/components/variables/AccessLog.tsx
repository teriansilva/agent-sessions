import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../lib/api";
import { sessionPathFromKey } from "../../lib/format";
import { engineName } from "../../app/engineRoster";
import { t as tr } from "../../lib/i18n/runtime";
import { useT } from "../../lib/i18n/useT";
import type { SecretAccessEntry } from "../../types/variables";
import styles from "../../routes/Variables.module.css";

/** Each outcome's and each refusal code's words, read when shown. */
const outcomeWords = (o: SecretAccessEntry["outcome"]): string => ({
  materialized: tr("variables.access.outcome.materialized"),
  pending: tr("variables.access.outcome.pending"),
  failed: tr("variables.access.outcome.failed"),
  refused: tr("variables.access.outcome.refused"),
  interrupted: tr("variables.access.outcome.interrupted"),
})[o];
const reasonWords = (code: string): string | undefined => ({
  access_off: tr("variables.access.reason.accessOff"),
  not_bound: tr("variables.access.reason.notBound"),
  not_offered: tr("variables.access.reason.notOffered"),
  needs_reentry: tr("variables.access.reason.needsReentry"),
  storage_unavailable: tr("variables.access.reason.storageUnavailable"),
  audit_unavailable: tr("variables.access.reason.auditUnavailable"),
  store_unavailable: tr("variables.access.reason.storeUnavailable"),
  launch_ended: tr("variables.access.reason.launchEnded"),
  launch_unconfirmed: tr("variables.access.reason.launchUnconfirmed"),
  project_changed: tr("variables.access.reason.projectChanged"),
  no_project: tr("variables.access.reason.noProject"),
  not_granted: tr("variables.access.reason.notGranted"),
  grant_revoked: tr("variables.access.reason.grantRevoked"),
} as Record<string, string>)[code];

function when(at: number, t: (id: string, values?: Record<string, unknown>) => string): string {
  const d = new Date(at * 1000);
  const today = new Date();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === today.toDateString()
    ? t("variables.access.today", { time })
    : t("variables.access.onDay", { day: d.toLocaleDateString(), time });
}

/** The newest agent requests for one secret (#1786): granted and refused, never a value. */
export function AccessLog({ vid, projectNames }: { vid: string; projectNames: Map<string, string> }) {
  const t = useT();
  const [entries, setEntries] = useState<SecretAccessEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    api.variableAccessLog(vid).then(r => { if (live) setEntries(r.entries); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [vid]);
  return <div className={styles.field}>
    <span>{t("variables.access.title")}</span>
    {failed ? <div className={styles.error} role="alert">{t("variables.access.unreadable")}</div>
      : entries === null ? <p className={styles.help}>{t("variables.access.loading")}</p>
      : entries.length === 0 ? <p className={styles.logEmpty}>{t("variables.access.empty")}</p>
      : <table className={styles.log}>
        <thead><tr><th>{t("variables.access.col.when")}</th><th>{t("variables.access.col.project")}</th><th className={styles.hideNarrow}>{t("variables.access.col.agent")}</th><th>{t("variables.access.col.session")}</th></tr></thead>
        <tbody>{entries.map((e, i) => {
          const href = e.outcome === "materialized" && e.session_key ? sessionPathFromKey(e.session_key) : null;
          // A code this build has no words for is shown as it came.
          const reason = reasonWords(e.reason ?? "") ?? e.reason ?? "";
          const outcome = e.outcome === "refused" || e.outcome === "failed"
            ? `${outcomeWords(e.outcome)} · ${reason}`
            : outcomeWords(e.outcome);
          return <tr key={i}>
            <td>{when(e.at, t)}</td>
            <td className={styles.dim}>{e.project_id ? projectNames.get(e.project_id) ?? e.project_id : "—"}</td>
            <td className={styles.hideNarrow}>{e.engine ? engineName(e.engine) : "—"}</td>
            <td>{href
              ? <Link to={href}>{t("variables.access.openSession")}</Link>
              : <span className={styles.dim}>{outcome}</span>}</td>
          </tr>;
        })}</tbody>
      </table>}
  </div>;
}
