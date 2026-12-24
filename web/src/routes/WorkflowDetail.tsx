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
import { errorWords } from "../lib/automations";
import { AUTOMATIONS_PATH, TEMPLATES_PATH, WORKFLOWS_PATH, automationPath, projectPath } from "../lib/routes";
import type { Workflow } from "../types/workflows";
import auto from "../components/automations/automations.module.css";
import styles from "../components/workflows/workflows.module.css";

function Unfinished({ w, onChanged }: { w: Workflow; onChanged: (w: Workflow) => void }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [discarding, setDiscarding] = useState<HTMLElement | null | false>(false);
  const discard = () => {
    setBusy(true);
    setError("");
    api.removeWorkflow(w.id).then(
      () => navigate(WORKFLOWS_PATH, { replace: true }),
      (e: unknown) => {
        setDiscarding(false);
        setError(errorWords(e, "Couldn’t discard this setup."));
        setBusy(false);
      },
    );
  };
  const go = () => {
    setBusy(true);
    setError("");
    api.workflowAct(w.id, "continue").then(onChanged, (e: unknown) =>
      setError(errorWords(e, "Couldn’t continue the setup.")),
    ).finally(() => setBusy(false));
  };
  return (
    <div className={auto.more} data-testid="workflow-unfinished">
      <div className={`${auto.notice} ${auto.noticeBad}`} role="status">
        <strong>The setup of “{w.title}” is not finished</strong>
        <span>{w.error || "It stopped before every part was made."} What exists so far is kept.</span>
      </div>
      <ul className={`${styles.parts} ${auto.more}`} aria-label="What the setup made so far">
        {(w.parts ?? []).map((p) => (
          <li key={p.step} data-state={p.state}>
            <Led tone={p.state === "done" ? "up" : p.state === "started" ? "degraded" : "idle"} />
            <span>
              {p.label}:{" "}
              {p.state === "done" ? "made" : p.state === "skipped" ? "not needed" : p.state === "started" ? "started" : "not yet"}
            </span>
          </li>
        ))}
      </ul>
      <div className={`${auto.noticeRow} ${auto.more}`}>
        {w.automation_id && (
          <Link className={auto.ghost} to={automationPath(w.automation_id)}>
            Open its automation
          </Link>
        )}
        {w.template_id && (
          <Link className={auto.ghost} to={`${TEMPLATES_PATH}/${encodeURIComponent(w.template_id)}`}>
            Open its prompt template
          </Link>
        )}
        {w.project_id && (
          <Link className={auto.ghost} to={projectPath(w.project_id)}>
            Open its project
          </Link>
        )}
      </div>
      {error && (
        <p className={`${auto.hint} ${auto.wordDown}`} role="alert">
          {error}
        </p>
      )}
      <div className={`${auto.formActions} ${auto.more}`}>
        <Link className={auto.ghost} to={WORKFLOWS_PATH}>
          <ArrowLeft size={14} aria-hidden="true" /> Workflow gallery
        </Link>
        <button
          type="button"
          className={auto.ghost}
          onClick={(e) => setDiscarding(e.currentTarget)}
          disabled={busy}
          data-testid="workflow-discard"
        >
          Discard this setup
        </button>
        <button type="button" className={auto.primary} onClick={go} disabled={busy} data-testid="workflow-continue">
          {busy ? "Continuing…" : "Continue setup"}
        </button>
      </div>
      {discarding !== false && (
        <ConfirmDialog
          tag="Workflow gallery"
          title={`Discard the setup of “${w.title}”?`}
          confirmLabel={busy ? "Discarding…" : "Discard setup"}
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
          <p>
            The setup is given up. If it already made an automation, that automation is deleted,
            so nothing runs from it.
          </p>
          <p>
            Kept: its project, its folder and every file in it, and its prompt template. You can
            set the workflow up again from the gallery.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}

export default function WorkflowDetail() {
  const { workflowId = "" } = useParams();
  const { data: w, error, loading, reload, set } = useRead<Workflow>(
    `workflow:${workflowId}`,
    () => api.workflow(workflowId),
    "Couldn’t read this workflow.",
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
                Workflows // <b>Set up</b>
              </span>
              <h1 id="workflow-title" className={auto.title}>
                {w?.title ?? "Workflow"}
              </h1>
            </div>
          </div>
          {error && !w ? (
            <div className={`${auto.notice} ${auto.noticeBad} ${auto.more}`} role="alert" data-testid="workflow-error">
              <strong>Couldn’t load this</strong>
              <span>{error}. Nothing was changed, and its schedule keeps running.</span>
              <div className={auto.noticeRow}>
                <button type="button" className={auto.ghost} onClick={reload} disabled={loading}>
                  <RefreshCw size={14} aria-hidden="true" /> {loading ? "Retrying…" : "Retry"}
                </button>
                <Link className={auto.ghost} to={AUTOMATIONS_PATH}>
                  Open Automations
                </Link>
              </div>
            </div>
          ) : !w ? (
            <p className={`${auto.lede} ${auto.more}`}>Loading…</p>
          ) : w.state === "installing" && w.in_progress !== false && !w.error ? (
            <p className={`${auto.lede} ${auto.more}`} role="status" data-testid="workflow-setting-up">
              Setting it up… This page opens its automation when it is ready.
            </p>
          ) : w.state === "ready" || w.state === "removed" ? (
            <div className={auto.empty} data-testid="workflow-gone">
              <strong>
                {w.state === "removed" ? "This workflow was removed" : "Its automation was deleted"}
              </strong>
              <span className={auto.hint}>
                What it made is kept: its prompt template, its project or folder and its files, its
                sessions and its artifacts. Set it up again from the gallery.
              </span>
              <div className={auto.noticeRow}>
                <Link className={auto.ghost} to={WORKFLOWS_PATH}>
                  <ArrowLeft size={14} aria-hidden="true" /> Workflow gallery
                </Link>
                <Link className={auto.ghost} to={AUTOMATIONS_PATH}>
                  Open Automations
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
