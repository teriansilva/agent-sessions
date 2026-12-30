/** Step 4 — Limits (#2221 P2b): the policy in one line, its fields folded behind it. What the line
 *  says is what is saved: the policy is always sent in full. */
import { useState } from "react";

import { blankForm, limitWarnings, limitsWords } from "../../../lib/automations";
import { useT } from "../../../lib/i18n/useT";
import type { AutomationList } from "../../../types/automations";
import styles from "../automations.module.css";
import { Fold, StepIssues, type StepProps } from "./bits";
import { fromLocalInput, toLocalInput } from "./time";

export function StepLimits({
  form,
  set,
  update,
  f,
  list,
}: StepProps & { list: AutomationList }) {
  const t = useT();
  // An unattended playbook run must be given an end here, so its field is not folded away.
  const [open, setOpen] = useState(form.actionKind === "run_playbook" && form.playStart === "unattended");
  const blank = blankForm(form.tz);
  const isDefault =
    form.concurrency === blank.concurrency &&
    form.maxRunsPerDay === blank.maxRunsPerDay &&
    form.pauseAfterFailures === blank.pauseAfterFailures &&
    form.expiresAt == null;
  return (
    <>
      <p className={styles.callout} data-testid="limits-summary">
        {isDefault
          ? t("automationWizard.limits.defaults", { words: limitsWords(form) })
          : t("automationWizard.limits.limits", { words: limitsWords(form) })}
      </p>
      <StepIssues problems={[]} warnings={limitWarnings(form, list.limits.warn).limits} />
      <Fold summary={t("automationWizard.limits.change")} open={open} onToggle={setOpen} testId="limits-more">
        <div className={styles.fields}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor={f("concurrency")}>
              {t("automationWizard.limits.concurrency")}
            </label>
            <select
              id={f("concurrency")}
              className={styles.control}
              value={form.concurrency}
              onChange={(e) => {
                const v = e.target.value === "skip" ? "skip" : "allow";
                update((x) => ({ ...x, concurrency: v }));
              }}
              data-testid="limit-concurrency"
            >
              <option value="skip">{t("automationWizard.limits.skip")}</option>
              <option value="allow">{t("automationWizard.limits.allow")}</option>
            </select>
          </div>
          {form.concurrency === "allow" && (
            <div className={styles.field}>
              <label className={styles.label} htmlFor={f("at-once")}>
                {t("automationWizard.limits.atOnce")}
              </label>
              <input
                id={f("at-once")}
                className={styles.control}
                type="number"
                min={1}
                value={form.maxConcurrent}
                onChange={(e) => set("maxConcurrent", Number(e.target.value))}
                data-testid="limit-at-once"
              />
            </div>
          )}
          <div className={styles.field}>
            <label className={styles.label} htmlFor={f("cap")}>
              {t("automationWizard.limits.perDay")}
            </label>
            <input
              id={f("cap")}
              className={styles.control}
              type="number"
              min={1}
              value={form.maxRunsPerDay}
              onChange={(e) => set("maxRunsPerDay", Number(e.target.value))}
              data-testid="limit-per-day"
            />
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor={f("pause")}>
              {t("automationWizard.limits.pause")}
            </label>
            <input
              id={f("pause")}
              className={styles.control}
              type="number"
              min={1}
              value={form.pauseAfterFailures}
              onChange={(e) => set("pauseAfterFailures", Number(e.target.value))}
              data-testid="limit-pause"
            />
          </div>
          <div className={styles.field}>
            <label className={styles.label} htmlFor={f("expires")}>
              {t("automationWizard.limits.expires")}
            </label>
            <input
              id={f("expires")}
              className={styles.control}
              type="datetime-local"
              value={toLocalInput(form.expiresAt)}
              onChange={(e) => set("expiresAt", fromLocalInput(e.target.value))}
              data-testid="limit-expires"
            />
          </div>
        </div>
      </Fold>
    </>
  );
}
