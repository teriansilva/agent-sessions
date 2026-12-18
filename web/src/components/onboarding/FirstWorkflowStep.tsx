/** First-run setup's last step (#2624, epic #2603 P3): pick a workflow, answer its questions, see
 *  it run.
 *
 *  **Nothing here is a second way to install.** The cards are the Workflows page's
 *  (`WorkflowCards`), the form is its setup form (`WorkflowSetupForm`): the same preview that
 *  writes nothing, the same install bound to the digest of the lines that were read.
 *
 *  **What is missing is fixed in place.** No API agent: back to the wizard's own Agents step. No
 *  projects folder (a fresh install has none): one press makes `~/BattleLab` and sets it, or the
 *  operator chooses a folder. Nothing is created before that press, and the notice says what a
 *  projects folder changes. The folder is ADDED to the configured ones. A press that made the
 *  folder but could not save the setting says so; pressing again is safe (making a folder that
 *  exists is not an error).
 *
 *  **One install, however the step is left.** The form's install id is kept for the tab
 *  (`requestScope`), so Back, a detour to Agents or closing setup and coming back cannot turn a
 *  retry after a lost answer into a second workflow. A read that failed says so and offers Retry; it never reads as "no
 *  workflows". */
import { useState } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";

import { useConfig, useConfigRefresh } from "../../app/config";
import { ApiError, api } from "../../lib/api";
import type { Workflow, WorkflowDefinitions, WorkflowNeed } from "../../types/workflows";
import { FolderPickerModal } from "../FolderPickerModal";
import auto from "../automations/automations.module.css";
import { DEFAULT_PROJECTS_FOLDER, allNeeds } from "./firstWorkflow";
import { WorkflowCards } from "../workflows/WorkflowCards";
import { useRead } from "../workflows/useWorkflows";
import wf from "../workflows/workflows.module.css";
import { WorkflowSetupForm } from "../../routes/WorkflowSetup";
import styles from "../../routes/Onboarding.module.css";

function Needs({
  needs,
  onAgents,
  onFixed,
}: {
  needs: WorkflowNeed[];
  onAgents: () => void;
  onFixed: () => void;
}) {
  const refreshConfig = useConfigRefresh();
  const config = useConfig();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [picking, setPicking] = useState<HTMLElement | null | false>(false);

  const setRoot = async (folder: () => Promise<string>) => {
    setBusy(true);
    setError("");
    try {
      const path = await folder();
      // Added to whatever is configured, never in place of it: this need shows when there is
      // none, but a root set meanwhile on another page must survive the press.
      const roots = config?.project_roots ?? [];
      await api.setPrefs({ project_roots: roots.includes(path) ? roots : [...roots, path] });
      refreshConfig();
      onFixed();
    } catch (e) {
      setError(
        e instanceof ApiError && e.message ? e.message : "Couldn’t set the projects folder.",
      );
    } finally {
      setBusy(false);
    }
  };
  const makeDefault = () =>
    void setRoot(async () => {
      const { home } = await api.fsDirs();
      return (await api.fsMkdir(home, DEFAULT_PROJECTS_FOLDER)).path;
    });

  return (
    <div className={wf.needs} data-testid="setup-workflow-needs">
      {needs.map((n) => (
        <div key={n.code} className={`${auto.notice} ${auto.noticeWarn}`} data-need={n.code}>
          <strong>{n.title}</strong>
          {n.code === "project_root" ? (
            <span>
              Workflows keep their files in a projects folder. BattleLab can make{" "}
              <code>~/{DEFAULT_PROJECTS_FOLDER}</code> and use it. From then on the session list
              shows sessions from that folder and from your projects.
            </span>
          ) : (
            <span>{n.detail}</span>
          )}
          {n.code === "api_agent" && (
            <div className={auto.noticeRow}>
              <button
                type="button"
                className={auto.ghost}
                onClick={onAgents}
                data-testid="setup-workflow-agents"
              >
                <ArrowLeft size={14} aria-hidden="true" /> Back to Agents
              </button>
            </div>
          )}
          {n.code === "project_root" && (
            <div className={auto.noticeRow}>
              <button
                type="button"
                className={auto.ghost}
                onClick={makeDefault}
                disabled={busy}
                data-testid="setup-workflow-make-folder"
              >
                {busy ? "Setting up…" : `Create ~/${DEFAULT_PROJECTS_FOLDER}`}
              </button>
              <button
                type="button"
                className={auto.ghost}
                onClick={(e) => setPicking(e.currentTarget)}
                disabled={busy}
                data-testid="setup-workflow-choose-folder"
              >
                Choose a folder…
              </button>
            </div>
          )}
          {n.code === "project_root" && error && (
            <span className={auto.wordDown} role="alert">
              {error}
            </span>
          )}
        </div>
      ))}
      {picking !== false && (
        <FolderPickerModal
          title="Choose your projects folder"
          aboveDialog
          onPick={(p) => {
            setPicking(false);
            void setRoot(async () => p);
          }}
          onCancel={() => setPicking(false)}
          returnFocusTo={picking}
        />
      )}
    </div>
  );
}

export function FirstWorkflowStep({
  onBack,
  onAgents,
  onFinish,
  onInstalled,
}: {
  onBack: () => void;
  /** Go to the wizard's Agents step. */
  onAgents: () => void;
  /** Finish setup without a workflow. */
  onFinish: () => void;
  onInstalled: (wf: Workflow) => void;
}) {
  const { data, error, loading, reload } = useRead<WorkflowDefinitions>(
    "definitions",
    // A first workflow is one that needs nothing set up before it: a mission item needs a
    // deployed playbook and a team, which a fresh install has not got (#2653).
    () =>
      api
        .workflowDefinitions()
        .then((d) => ({ ...d, definitions: d.definitions.filter((x) => !x.mission) })),
    "Couldn’t read the workflows.",
  );
  const [pickedId, setPickedId] = useState<string | null>(null);
  const picked = data?.definitions.find((d) => d.id === pickedId) ?? null;
  // With something missing for every workflow there is nothing to pick yet: say what, at once.
  const blocked =
    !!data && data.definitions.length > 0 && data.definitions.every((d) => d.needs?.length);
  const needs = picked ? (picked.needs ?? []) : blocked && data ? allNeeds(data.definitions) : [];
  // `recheck` is the form's own: a need its PREVIEW found (the definitions said ready) is only
  // gone once that preview is read again, with the answers kept.
  const fixes = (list: WorkflowNeed[], recheck?: () => void) => (
    <Needs
      needs={list}
      onAgents={onAgents}
      onFixed={() => {
        reload();
        recheck?.();
      }}
    />
  );

  const foot = (
    <div className={styles.footRow}>
      <button
        type="button"
        className={styles.ghost}
        onClick={onFinish}
        data-testid="setup-workflow-finish"
      >
        Finish without a workflow
      </button>
      <span className={styles.grow} />
      <button
        type="button"
        className={styles.btn}
        onClick={picked ? () => setPickedId(null) : onBack}
      >
        <ArrowLeft size={14} /> {picked ? "Other workflows" : "Back"}
      </button>
      {needs.length > 0 && (
        <button
          type="button"
          className={styles.btn}
          onClick={reload}
          disabled={loading}
          data-testid="setup-workflow-recheck"
        >
          <RefreshCw size={14} aria-hidden="true" /> {loading ? "Checking…" : "Check again"}
        </button>
      )}
    </div>
  );

  let body;
  if (error && !data)
    body = (
      <>
        <div
          className={`${auto.notice} ${auto.noticeBad}`}
          role="alert"
          data-testid="setup-workflow-error"
        >
          <strong>Couldn’t load the workflows</strong>
          <span>
            {error}. Nothing was changed. You can finish setup and add a workflow later under
            Workflows.
          </span>
          <div className={auto.noticeRow}>
            <button type="button" className={auto.ghost} onClick={reload} disabled={loading}>
              <RefreshCw size={14} aria-hidden="true" /> {loading ? "Retrying…" : "Retry"}
            </button>
          </div>
        </div>
        {foot}
      </>
    );
  else if (!data)
    body = (
      <>
        <p className={styles.copy} role="status" data-testid="setup-workflow-loading">
          Loading the workflows…
        </p>
        {foot}
      </>
    );
  else if (data.definitions.length === 0)
    body = (
      <>
        <p className={styles.copy} data-testid="setup-workflow-none">
          This build has no workflows to add. Finish setup; Workflows lists them when
          there are some.
        </p>
        {foot}
      </>
    );
  else if (needs.length > 0)
    body = (
      <>
        <p className={styles.copy}>
          {needs.length === 1 ? "One thing is" : `${needs.length} things are`} missing before
          {picked ? " this workflow" : " a workflow"} can run. Nothing was changed.
        </p>
        {fixes(needs)}
        {error && (
          // A re-read that failed answered nothing: the needs above are the last answer.
          <div
            className={`${auto.notice} ${auto.noticeBad}`}
            role="alert"
            data-testid="setup-workflow-recheck-error"
          >
            <strong>Couldn’t check again</strong>
            <span>{error}. What is shown is the last answer; it may be out of date.</span>
          </div>
        )}
        {foot}
      </>
    );
  else if (picked)
    body = (
      <div className={styles.workflowForm}>
        <WorkflowSetupForm
          key={picked.id}
          defn={picked}
          engines={data.engines}
          onBack={() => setPickedId(null)}
          backLabel="Other workflows"
          onInstalled={onInstalled}
          renderNeeds={fixes}
          requestScope="first-run"
        />
        <p className={styles.copy}>
          <button
            type="button"
            className={styles.linkBtn}
            onClick={onFinish}
            data-testid="setup-workflow-finish"
          >
            Finish without a workflow
          </button>
        </p>
      </div>
    );
  else
    body = (
      <>
        <WorkflowCards definitions={data.definitions} onPick={(d) => setPickedId(d.id)} />
        {foot}
      </>
    );

  return (
    <div className={styles.stepPane} data-testid="setup-workflow-step">
      <h2 className={styles.h2}>{picked ? picked.title : "Your first workflow"}</h2>
      <p className={styles.desc}>
        {picked
          ? picked.summary
          : "A workflow does one job for you on a schedule. Pick one, answer a few questions, and see a first result."}
      </p>
      <div className={styles.stepBody}>{body}</div>
    </div>
  );
}
