/** A speech compatibility report (#1397): **Test both**, and the check **Use this machine** runs. */
import { useT } from "../lib/i18n/useT";
import type { ConformanceReport } from "../types/voice";
import h from "./HqCallsSettings.module.css";

export function ConformanceReportView({ report, testId = "hq-calls-report" }: { report: ConformanceReport; testId?: string }) {
  const t = useT();
  return (
    <div className={h.report} data-testid={testId} data-usable={report.usable}>
      <p className={h.reportHead}>
        <span className={`nj-stamp ${report.usable ? "is-ok" : "is-down"}`}>
          {report.usable ? t("hqCalls.report.usable") : t("hqCalls.report.notUsable")}
        </span>
      </p>
      <ul className={h.checks}>
        {report.checks.map((c) => (
          <li key={c.id} data-testid="hq-calls-check" data-ok={c.ok} data-required={c.required}>
            <span className={`hud-led ${c.ok ? "up" : c.required ? "down" : "att"}`} aria-hidden="true" />
            <span className={h.checkId}>{c.id}</span>
            <span className={h.checkWord}>{c.ok ? t("hqCalls.report.ok") : c.required ? t("hqCalls.report.failed") : t("hqCalls.report.missing")}</span>
            {c.note ? <span className={h.checkNote}>{c.note}</span> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
