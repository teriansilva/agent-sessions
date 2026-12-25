/** The picker after New project (#2624, epic #2603 P3): the workflows that fit the project's
 *  folder, and the one setup form.
 *
 *  **The project already exists when this shows.** Every state here says so and none of them can
 *  undo it: a list that failed to load, a folder workflows may not use, nothing that fits and
 *  something missing are four different things to say, and all leave the wizard's own exits (open
 *  the project, start a session) in place below.
 *
 *  **Which workflows fit is the server's answer** (`GET /api/workflows/definitions?folder=`), so
 *  this file holds no rule of its own about folders. **Nothing here is a second way to install:**
 *  the cards are `WorkflowCards`, the form is `WorkflowSetupForm` with the project's folder as its
 *  `folder`, which is the folder install of #2610: no second project is made. */
import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";

import auto from "../components/automations/automations.module.css";
import { WorkflowCards } from "../components/workflows/WorkflowCards";
import { WorkflowNeeds } from "../components/workflows/WorkflowNeeds";
import { useRead } from "../components/workflows/useWorkflows";
import { api } from "../lib/api";
import { keep } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import type { Workflow, WorkflowDefinition, WorkflowDefinitions } from "../types/workflows";
import { WorkflowSetupForm } from "./WorkflowSetup";
import styles from "./NewProject.module.css";

export function NewProjectWorkflow({
  folder,
  picked,
  onPick,
  onInstalled,
}: {
  /** The created project's folder. */
  folder: string;
  /** The picked workflow's id. The wizard holds it: its heading names the workflow. */
  picked: string | null;
  onPick: (d: WorkflowDefinition | null) => void;
  onInstalled: (wf: Workflow) => void;
}) {
  const t = useT();
  const { data, error, loading, reload } = useRead<WorkflowDefinitions>(
    `definitions:${folder}`,
    () => api.workflowDefinitions(folder),
    keep("newProject.workflows.readFailed"),
  );
  // "Check again" answered and the thing is still missing: say so, or the press looks dead.
  const [checked, setChecked] = useState(false);
  const defn = data?.definitions.find((d) => d.id === picked) ?? null;
  // The folder itself is refused (outside the project folders, excluded): that is said once, up
  // front, with its fix. It is NOT "nothing fits": every workflow would fit a folder that may be
  // used.
  const refused =
    data && data.definitions.every((d) => d.needs?.some((n) => n.code === "folder"))
      ? (data.definitions[0]?.needs ?? []).filter((n) => n.code === "folder")
      : [];
  // A re-read can take the picked workflow away: the folder became refused, or it no longer
  // fits. The wizard hides its own exits (open the project, start a session) while a workflow is
  // picked, so the pick is given up here, or the created project would be left with no way on.
  const gone = picked !== null && data !== null && (refused.length > 0 || defn === null);
  useEffect(() => {
    if (gone) onPick(null);
    // `onPick` is the wizard's state setter; `gone` is the only thing this follows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gone]);

  if (error && !data)
    return (
      <div
        className={`${auto.notice} ${auto.noticeBad}`}
        role="alert"
        data-testid="np-workflows-error"
      >
        <strong>{t("newProject.workflows.loadFailed")}</strong>
        <span>{t("newProject.workflows.loadFailedBody", { error })}</span>
        <div className={auto.noticeRow}>
          <button type="button" className={auto.ghost} onClick={reload} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" /> {loading ? t("newProject.workflows.retrying") : t("newProject.workflows.retry")}
          </button>
        </div>
      </div>
    );
  if (!data)
    return (
      <p className={styles.hint} role="status" data-testid="np-workflows-loading">
        {t("newProject.workflows.loading")}
      </p>
    );
  // A re-read that FAILED answered nothing: what is on screen is the last answer the server
  // gave. Say that, with Retry, and never report it as "still missing".
  const stale = error ? (
    <div
      className={`${auto.notice} ${auto.noticeBad}`}
      role="alert"
      data-testid="np-workflows-recheck-error"
    >
      <strong>{t("newProject.workflows.recheckFailed")}</strong>
      <span>{t("newProject.workflows.recheckFailedBody", { error })}</span>
      <div className={auto.noticeRow}>
        <button
          type="button"
          className={auto.ghost}
          onClick={reload}
          disabled={loading}
          data-testid="np-workflows-recheck-retry"
        >
          <RefreshCw size={14} aria-hidden="true" /> {loading ? t("newProject.workflows.retrying") : t("newProject.workflows.retry")}
        </button>
      </div>
    </div>
  ) : null;
  const answered = checked && !loading && !error;
  const recheck = (
    <button
      type="button"
      className={auto.ghost}
      onClick={() => {
        setChecked(true);
        reload();
      }}
      disabled={loading}
      data-testid="np-workflows-recheck"
    >
      <RefreshCw size={14} aria-hidden="true" /> {loading ? t("newProject.workflows.checking") : t("newProject.workflows.checkAgain")}
    </button>
  );
  if (refused.length > 0)
    return (
      <div className={styles.picker} data-testid="np-workflows-refused">
        <p className={styles.hint}>{t("newProject.workflows.refused")}</p>
        <WorkflowNeeds needs={refused} />
        <div className={auto.formActions}>{recheck}</div>
        {stale}
        {answered && (
          <p className={styles.hint} role="status">
            {t("newProject.workflows.stillRefused")}
          </p>
        )}
      </div>
    );
  if (data.definitions.length === 0)
    return (
      <div className={auto.empty} data-testid="np-workflows-none">
        <strong>{t("newProject.workflows.none")}</strong>
        <span className={auto.hint}>{t("newProject.workflows.noneBody")}</span>
      </div>
    );
  if (defn) {
    const needs = defn.needs ?? [];
    if (needs.length > 0)
      return (
        <div className={styles.picker} data-testid="np-workflow-needs">
          <p className={styles.hint}>
            {t("newProject.workflows.missing", { count: needs.length, n: String(needs.length) })}
          </p>
          <WorkflowNeeds needs={needs} />
          <div className={auto.formActions}>
            <button
              type="button"
              className={auto.ghost}
              onClick={() => onPick(null)}
              data-testid="workflow-setup-back"
            >
              {t("newProject.workflows.other")}
            </button>
            {recheck}
          </div>
          {stale}
          {answered && (
            <p className={styles.hint} role="status">
              {t("newProject.workflows.stillMissing")}
            </p>
          )}
        </div>
      );
    return (
      <div className={styles.picker}>
        <WorkflowSetupForm
          key={defn.id}
          defn={defn}
          engines={data.engines}
          folder={folder}
          requestScope={`project:${folder}`}
          onBack={() => onPick(null)}
          backLabel={t("newProject.workflows.other")}
          onInstalled={onInstalled}
        />
      </div>
    );
  }
  return (
    <div className={styles.picker} data-testid="np-workflows">
      <WorkflowCards definitions={data.definitions} onPick={onPick} />
    </div>
  );
}
