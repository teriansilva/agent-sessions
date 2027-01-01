/** Step 5 — Review & enable (#2221 P2b): the name, the draft in the form's words, the SAVED scope in
 *  the server's words (`scope_lines`), then Save — a new automation is always saved OFF — and the
 *  existing enable / consent flow. Nothing here derives a scope: what is consented to is the
 *  server's. */
import type { ReactNode } from "react";

import { engineName } from "../../../app/engineRoster";
import { InFlightNote, KillSwitchNotice, StateWord } from "../AutomationBits";
import {
  startsAgents,
  actionLabel,
  eventsWords,
  formTrigger,
  limitsWords,
  triggerWords,
  type EditorForm,
  limitWarnings,
} from "../../../lib/automations";
import { said, type Said } from "../../../lib/i18n/said";
import { useT } from "../../../lib/i18n/useT";
import type { Automation, AutomationList } from "../../../types/automations";
import type { WebhookPreset } from "../../../types/webhooks";
import styles from "../automations.module.css";
import { StepIssues, type StepProps } from "./bits";
import w from "./wizard.module.css";

export function StepReview({
  form,
  set,
  f,
  list,
  saved,
  dirty,
  presets,
  projectName,
  problems,
  error,
  notice,
  inFlight,
  actions,
  secretPanel,
}: StepProps & {
  list: AutomationList;
  saved: Automation | null;
  dirty: boolean;
  presets: WebhookPreset[];
  projectName: (id: string) => string;
  problems: string[];
  error: ReactNode;
  notice: Said | null;
  inFlight: string;
  actions: ReactNode;
  /** "Call a webhook" (#2248 P2): the signing secret from the save that made it, shown once. */
  secretPanel?: ReactNode;
}) {
  const t = useT();
  const trigger = triggerWords(formTrigger(form));
  const events = eventsWords(form, presets);
  const unusual = limitWarnings(form, list.limits.warn);
  return (
    <>
      {saved && (
        <p className={styles.lede} data-testid="editor-state">
          <StateWord state={saved.state} /> ·{" "}
          {saved.enabled
            ? t("automationWizard.review.stateOn", { revision: String(saved.revision) })
            : t("automationWizard.review.stateOff", { revision: String(saved.revision) })}
        </p>
      )}
      {!list.loop.enabled && <KillSwitchNotice />}

      <div className={styles.field}>
        <label className={styles.label} htmlFor={f("name")}>
          {t("automationWizard.review.name")}
        </label>
        <input
          id={f("name")}
          className={styles.control}
          value={form.name}
          maxLength={80}
          onChange={(e) => set("name", e.target.value)}
          data-testid="automation-name"
        />
      </div>

      <dl className={w.summary} data-testid="wizard-summary">
        <dt>{t("automationWizard.review.when")}</dt>
        <dd>
          {trigger.label} — {trigger.detail}
        </dd>
        {events && (
          <>
            <dt>{t("automationWizard.review.events")}</dt>
            <dd data-testid="summary-events">{events}</dd>
          </>
        )}
        <dt>{t("automationWizard.review.what")}</dt>
        <dd>{whatWords(form, projectName, t)}</dd>
        <dt>{t("automationWizard.review.limits")}</dt>
        <dd>{limitsWords(form)}</dd>
      </dl>

      <section className={styles.panel} aria-labelledby={f("scope")} data-testid="editor-scope">
        <h2 id={f("scope")} className={styles.panelTitle}>
          {t("automationWizard.review.scopeTitle")}
        </h2>
        {saved && !saved.scope ? (
          <p className={styles.hint} data-testid="editor-scope-unavailable">
            {t("automationWizard.review.scopeUnavailable")}
          </p>
        ) : saved && saved.scope_lines.length > 0 ? (
          <ul className={styles.scopeLines} data-testid="editor-scope-lines">
            {saved.scope_lines.map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ul>
        ) : (
          <p className={styles.hint}>
            {t("automationWizard.review.scopeUnsaved")}
          </p>
        )}
        {saved && dirty && (
          <div className={`${styles.notice} ${styles.noticeWarn} ${styles.more}`} data-testid="editor-draft">
            <strong>{t("automationWizard.review.unsaved")}</strong>
            <span>
              {t("automationWizard.review.draft", {
                action: actionLabel(form.actionKind).toLowerCase(),
                trigger: trigger.label.toLowerCase(),
                detail: trigger.detail,
                bypass: startsAgents(form.actionKind) && form.bypass ? "yes" : "no",
                close: form.actionKind === "start_session" && form.closeWhenDone ? "yes" : "no",
                enabled: saved.enabled ? "yes" : "no",
              })}
            </span>
          </div>
        )}
        <p className={`${styles.hint} ${styles.more}`}>
          {t("automationWizard.review.widens")}
        </p>
      </section>

      <StepIssues problems={problems} warnings={[...unusual.when, ...unusual.limits]} testId="editor-problems" />
      {error}
      {notice && (
        <div className={`${styles.notice} ${styles.noticeOk}`} role="status" data-testid="editor-notice">
          {said(t, notice)}
          {inFlight && <InFlightNote text={inFlight} />}
        </div>
      )}
      {secretPanel}
      <div className={w.actions}>{actions}</div>
    </>
  );
}

type T = (id: string, values?: Record<string, unknown>) => string;

function whatWords(form: EditorForm, projectName: (id: string) => string, t: T): string {
  const label = actionLabel(form.actionKind);
  switch (form.actionKind) {
    case "start_mission":
      return form.projectId ? t("automationWizard.what.inProject", { label, project: projectName(form.projectId) }) : label;
    case "start_session":
      return [
        label,
        form.engine && engineName(form.engine),
        form.folder && t("automationWizard.what.inFolder", { folder: form.folder }),
      ]
        .filter(Boolean)
        .join(" · ");
    case "send_to_session":
      return form.sessionKey ? `${label} · ${form.sessionKey}` : label;
    case "tell_hq":
      return t("automationWizard.what.tellHq", { label });
    case "send_message":
      return form.recipient ? t("automationWizard.what.to", { label, recipient: form.recipient }) : label;
    case "write_memory":
      return form.projectId ? t("automationWizard.what.inProject", { label, project: projectName(form.projectId) }) : label;
    case "publish_artifact":
      return form.artifactPath.trim() ? `${label} · ${form.artifactPath.trim()}` : label;
    case "call_webhook":
      return form.destination.trim() ? `${label} · ${form.destination.trim()}` : label;
    case "run_command":
      return form.runProgram.trim() ? `${label} · ${form.runProgram.trim()}` : label;
    case "close_session":
      return t("automationWizard.what.sameItem", { label });
    case "run_script":
      return form.runScript.trim() ? `${label} · ${form.runScript.trim()}` : label;
    case "run_playbook":
      return [
        label,
        form.playFlow && t("automationWizard.what.procedure", { flow: form.playFlow }),
        form.projectId && t("automationWizard.what.inProjectPart", { project: projectName(form.projectId) }),
        form.playStart === "unattended" ? t("automationWizard.what.unattended") : t("automationWizard.what.approveEach"),
      ]
        .filter(Boolean)
        .join(" · ");
  }
}
