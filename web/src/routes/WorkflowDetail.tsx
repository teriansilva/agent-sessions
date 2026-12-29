/** Where a set-up workflow went (#2653). A workflow is not a thing of its own: setting one up
 *  creates an ordinary automation (with its prompt template and, where one fits, its specialist),
 *  and that automation's page is where it is watched, changed, paused, run and deleted. So this
 *  route only forwards there. It keeps answering because links to it exist: older notifications,
 *  artifacts' "from" chips, and the setup form's own "installed" step.
 *
 *  Three things it can say instead of forwarding:
 *  - **its setup is not finished** (a step was refused, or its first run is still being started):
 *    what exists so far, **Continue setup** to finish it, and **Discard this setup** for one
 *    that will not finish (its project, folder and files are kept);
 *  - **its automation was deleted**: that sentence, and the gallery;
 *  - **it could not be read**: an error with Retry, never "not found". */
import { useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, RefreshCw } from "lucide-react";

import { Led } from "../components/automations/AutomationBits";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import { REFRESH_MS, useRead } from "../components/workflows/useWorkflows";
import { api } from "../lib/api";
import { errorMessage } from "../lib/automations";
import { rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { AUTOMATIONS_PATH, TEMPLATES_PATH, WORKFLOWS_PATH, automationPath, projectPath } from "../lib/routes";
import type { Workflow } from "../types/workflows";
import auto from "../components/automations/automations.module.css";
import styles from "../components/workflows/workflows.module.css";

function Unfinished({ w, onChanged }: { w: Workflow; onChanged: (w: Workflow) => void }) {
  const t = useT();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  const [discarding, setDiscarding] = useState<HTMLElement | null | false>(false);
  const discard = () => {
    setBusy(true);
    setError("");
    api.removeWorkflow(w.id).then(
      () => navigate(WORKFLOWS_PATH, { replace: true }),
      (e: unknown) => {
        setDiscarding(false);
        setError(errorMessage(e, keep("workflows.detail.discardFailed")));
        setBusy(false);
      },
    );
  };
  const go = () => {
    setBusy(true);
    setError("");
    api.workflowAct(w.id, "continue").then(onChanged, (e: unknown) =>
      setError(errorMessage(e, keep("workflows.detail.continueFailed"))),
    ).finally(() => setBusy(false));
  };
  return (
    <div className={auto.more} data-testid="workflow-unfinished">
      <div className={`${auto.notice} ${auto.noticeBad}`} role="status">
        <strong>{t("workflows.detail.unfinishedTitle", { title: w.title })}</strong>
        <span>
          {t("workflows.detail.unfinishedBody", {
            reason: w.error || t("workflows.detail.unfinishedDefault"),
          })}
        </span>
      </div>
      <ul className={`${styles.parts} ${auto.more}`} aria-label={t("workflows.detail.partsLabel")}>
        {(w.parts ?? []).map((p) => (
          <li key={p.step} data-state={p.state}>
            <Led tone={p.state === "done" ? "up" : p.state === "started" ? "degraded" : "idle"} />
            <span>
              {t("workflows.detail.partLine", {
                label: p.label,
                state:
                  p.state === "done"
                    ? t("workflows.detail.part.done")
                    : p.state === "skipped"
                      ? t("workflows.detail.part.skipped")
                      : p.state === "started"
                        ? t("workflows.detail.part.started")
                        : t("workflows.detail.part.pending"),
              })}
            </span>
          </li>
        ))}
      </ul>
      <div className={`${auto.noticeRow} ${auto.more}`}>
        {w.automation_id && (
          <Link className={auto.ghost} to={automationPath(w.automation_id)}>
            {t("workflows.detail.openAutomation")}
          </Link>
        )}
        {w.template_id && (
          <Link className={auto.ghost} to={`${TEMPLATES_PATH}/${encodeURIComponent(w.template_id)}`}>
            {t("workflows.detail.openTemplate")}
          </Link>
        )}
        {w.project_id && (
          <Link className={auto.ghost} to={projectPath(w.project_id)}>
            {t("workflows.detail.openProject")}
          </Link>
        )}
      </div>
      {error && (
        <p className={`${auto.hint} ${auto.wordDown}`} role="alert">
          {said(t, error)}
        </p>
      )}
      <div className={`${auto.formActions} ${auto.more}`}>
        <Link className={auto.ghost} to={WORKFLOWS_PATH}>
          <ArrowLeft size={14} aria-hidden="true" /> {t("workflows.common.gallery")}
        </Link>
        <button
          type="button"
          className={auto.ghost}
          onClick={(e) => setDiscarding(e.currentTarget)}
          disabled={busy}
          data-testid="workflow-discard"
        >
          {t("workflows.detail.discard")}
        </button>
        <button type="button" className={auto.primary} onClick={go} disabled={busy} data-testid="workflow-continue">
          {busy ? t("workflows.detail.continuing") : t("workflows.detail.continue")}
        </button>
      </div>
      {discarding !== false && (
        <ConfirmDialog
          tag={t("workflows.common.gallery")}
          title={t("workflows.detail.discardTitle", { title: w.title })}
          confirmLabel={busy ? t("workflows.detail.discarding") : t("workflows.detail.discardConfirm")}
          danger
          busy={busy}
          onCancel={() => setDiscarding(false)}
          onConfirm={discard}
          returnFocusTo={discarding}
          markers={{
            dialog: { "data-testid": "workflow-discard-dialog" },
            confirm: { "data-testid": "workflow-discard-confirm" },
          }}
        >
          <p>{t("workflows.detail.discardBody")}</p>
          <p>{t("workflows.detail.discardKept")}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

export default function WorkflowDetail() {
  const t = useT();
  const { workflowId = "" } = useParams();
  const { data: w, error, loading, reload, set } = useRead<Workflow>(
    `workflow:${workflowId}`,
    () => api.workflow(workflowId),
    keep("workflows.detail.readFailed"),
    REFRESH_MS,
  );
  // Set up and its automation exists: the automation's page is the page.
  if (w && w.state === "ready" && w.automation_id)
    return <Navigate to={automationPath(w.automation_id)} replace />;
  return (
    <div className={auto.page} data-testid="workflow-page">
      <div className={auto.stack}>
        <section className={auto.panel} aria-labelledby="workflow-title">
          <div className={auto.head}>
            <div className={auto.headText}>
              <span className={`nj-kicker ${auto.kicker}`}>
                <span className="nj-notch" aria-hidden="true" />
                {rich(t("workflows.detail.kicker"), [(x) => <b>{x}</b>])}
              </span>
              <h1 id="workflow-title" className={auto.title}>
                {w?.title ?? t("workflows.detail.title")}
              </h1>
            </div>
          </div>
          {error && !w ? (
            <div className={`${auto.notice} ${auto.noticeBad} ${auto.more}`} role="alert" data-testid="workflow-error">
              <strong>{t("workflows.detail.loadFailed")}</strong>
              <span>{t("workflows.detail.loadFailedBody", { error })}</span>
              <div className={auto.noticeRow}>
                <button type="button" className={auto.ghost} onClick={reload} disabled={loading}>
                  <RefreshCw size={14} aria-hidden="true" /> {loading ? t("workflows.common.retrying") : t("workflows.common.retry")}
                </button>
                <Link className={auto.ghost} to={AUTOMATIONS_PATH}>
                  {t("workflows.common.openAutomations")}
                </Link>
              </div>
            </div>
          ) : !w ? (
            <p className={`${auto.lede} ${auto.more}`}>{t("workflows.common.loading")}</p>
          ) : w.state === "installing" && w.in_progress !== false && !w.error ? (
            <p className={`${auto.lede} ${auto.more}`} role="status" data-testid="workflow-setting-up">
              {t("workflows.detail.settingUp")}
            </p>
          ) : w.state === "ready" || w.state === "removed" ? (
            <div className={auto.empty} data-testid="workflow-gone">
              <strong>
                {w.state === "removed" ? t("workflows.detail.removed") : t("workflows.detail.automationDeleted")}
              </strong>
              <span className={auto.hint}>{t("workflows.detail.goneBody")}</span>
              <div className={auto.noticeRow}>
                <Link className={auto.ghost} to={WORKFLOWS_PATH}>
                  <ArrowLeft size={14} aria-hidden="true" /> {t("workflows.common.gallery")}
                </Link>
                <Link className={auto.ghost} to={AUTOMATIONS_PATH}>
                  {t("workflows.common.openAutomations")}
                </Link>
              </div>
            </div>
          ) : (
            <Unfinished w={w} onChanged={set} />
          )}
        </section>
      </div>
    </div>
  );
}
