/** Set up one workflow (#2604): its few questions, what it will do in the server's own words, and
 *  one button. The lines under "What it will do" come from a preview that writes nothing; the
 *  button sends the digest of exactly those lines, so what is confirmed is what was read. A second
 *  click sends the same `request_id` and is the same workflow. When something is missing (no API
 *  agent, no projects folder) the form is replaced by what to fix and where.
 *
 *  **Where it runs (#2610).** A new project of its own is the default and sends no `folder`. With
 *  "A folder, no project" the chosen folder is sent; one the server refuses is said in place of
 *  the lines, and the form stays so another folder can be chosen.
 *
 *  **What it sets up (#2653).** The preview also names every ordinary object the confirmation
 *  creates or uses (automation, prompt template, specialist, skill, project), each with the place
 *  it is opened afterwards, and each question says where its answer is kept. An item that brings
 *  a specialist can be set up without it; when the picked agent cannot run one, the form says so.
 *
 *  `WorkflowSetupForm` is the ONE setup form (#2624): first-run setup shows it too, with its own
 *  Back and its own "what happens after the install". It never gets a second way to install. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, RefreshCw } from "lucide-react";

import { FolderPickerModal } from "../components/FolderPickerModal";
import { Seg } from "../components/automations/wizard/bits";
import { WorkflowBlocks } from "../components/workflows/WorkflowBlocks";
import { WorkflowFields } from "../components/workflows/WorkflowFields";
import { WorkflowNeeds } from "../components/workflows/WorkflowNeeds";
import { useRead } from "../components/workflows/useWorkflows";
import { ApiError, api } from "../lib/api";
import { errorWords } from "../lib/automations";
import { WORKFLOWS_ADD_PATH, workflowPath } from "../lib/routes";
import {
  answersBody,
  forgetRequestId,
  heldRequestId,
  initialAnswers,
  missingAnswers,
  newRequestId,
} from "../lib/workflows";
import type {
  Workflow,
  WorkflowDefinition,
  WorkflowDefinitions,
  WorkflowEngine,
  WorkflowNeed,
  WorkflowPreview,
} from "../types/workflows";
import auto from "../components/automations/automations.module.css";
import styles from "../components/workflows/workflows.module.css";

const PREVIEW_DELAY_MS = 350;

export function WorkflowSetupForm({
  defn,
  engines,
  onBack,
  backLabel = "Back",
  onInstalled,
  renderNeeds,
  requestScope,
  folder: fixedFolder,
}: {
  defn: WorkflowDefinition;
  engines: WorkflowEngine[];
  /** Where Back goes. Without it: the Workflows page's list of workflows to add. */
  onBack?: () => void;
  backLabel?: string;
  /** After the install answered. Without it: open the workflow's page. */
  onInstalled?: (wf: Workflow) => void;
  /** How a preview's missing things are shown. Without it: each with a link to its setting.
   *  `recheck` reads the preview again with the answers as they are: a host that fixes a missing
   *  thing in place calls it, or the form would keep showing what is no longer missing. */
  renderNeeds?: (needs: WorkflowNeed[], recheck: () => void) => ReactNode;
  /** Set by a host that can unmount this form (its own Back, a detour to fix something, leaving
   *  the flow): the install id is then kept per `requestScope` and workflow until the install
   *  answers, so a retry after a lost answer is the same workflow and not a second one. */
  requestScope?: string;
  /** The folder it runs in, already decided (the picker after New project, #2624): the "where"
   *  question is not asked, and the install is the same `folder` install as any other. */
  folder?: string;
}) {
  const navigate = useNavigate();
  const back = onBack ? (
    <button type="button" className={auto.ghost} onClick={onBack} data-testid="workflow-setup-back">
      {backLabel}
    </button>
  ) : (
    <Link className={auto.ghost} to={WORKFLOWS_ADD_PATH}>
      {backLabel}
    </Link>
  );
  const [requestId, setRequestId] = useState(() =>
    requestScope ? heldRequestId(requestScope, defn.id) : newRequestId(),
  );
  /** The server refused this install for good (it was already started with other answers, its
   *  folder exists, the limit is reached): the same id would be refused again, so the form offers
   *  a new one instead of a dead end. */
  const [refused, setRefused] = useState(false);
  const [values, setValues] = useState(() => initialAnswers(defn));
  const [engine, setEngine] = useState(engines[0]?.id ?? "");
  const [runNow, setRunNow] = useState(defn.first_run);
  /** Only sent when the operator declines the item's specialist: the default is the item as is. */
  const [noSpecialist, setNoSpecialist] = useState(false);
  const [where, setWhere] = useState<"project" | "folder">(
    fixedFolder ? "folder" : "project",
  );
  const [folder, setFolder] = useState(fixedFolder ?? "");
  /** A mission item (#2653) installs nothing: it only asks which project has its playbook. */
  const mission = !!defn.mission;
  const [projectId, setProjectId] = useState("");
  const [picking, setPicking] = useState<HTMLElement | null | false>(false);
  const [preview, setPreview] = useState<{ key: string; data: WorkflowPreview } | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** Counts the asks to read the preview again; the count itself means nothing. */
  const [checks, setChecks] = useState(0);
  const [rechecking, setRechecking] = useState(false);
  const recheck = () => {
    setRechecking(true);
    setChecks((n) => n + 1);
  };
  const sending = useRef(false);

  const missing = missingAnswers(defn, values);
  const body = useMemo(
    () =>
      mission
        ? {
            definition_id: defn.id,
            request_id: requestId,
            answers: answersBody(defn, values),
            ...(projectId ? { project_id: projectId } : {}),
          }
        : {
      definition_id: defn.id,
      request_id: requestId,
      answers: answersBody(defn, values),
      ...(engine ? { engine } : {}),
      run_now: runNow,
      ...(where === "folder" && folder ? { folder } : {}),
      ...(noSpecialist ? { specialist: false } : {}),
    },
    [defn, mission, projectId, requestId, values, engine, runNow, where, folder, noSpecialist],
  );
  const key = JSON.stringify(body);
  const noFolder = where === "folder" && !folder;
  const complete = missing.length === 0 && !noFolder;

  useEffect(() => {
    if (!complete) return;
    const ctl = new AbortController();
    const timer = window.setTimeout(() => {
      api.previewWorkflow(body, ctl.signal).then(
        (data) => {
          setPreview({ key, data });
          setPreviewError("");
          setRechecking(false);
        },
        (e: unknown) => {
          if (ctl.signal.aborted) return;
          setPreviewError(errorWords(e, "Couldn’t check this setup."));
          setRechecking(false);
        },
      );
    }, PREVIEW_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      ctl.abort();
    };
    // `key` is `body` as text: the preview is re-read exactly when what would be sent changes, and
    // when asked (`recheck`): what is missing can be fixed without any answer changing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, complete, checks]);

  const current = complete && preview?.key === key ? preview.data : null;
  const shown = preview?.data ?? null;
  const needs = shown && !shown.ready ? shown.needs : [];
  // A folder that can't be used is this form's own answer to fix, so the form stays.
  // So is the project of a mission item: the picker below answers it.
  const folderNeed = mission
    ? needs.filter((n) => n.code === "project")
    : where === "folder"
      ? needs.filter((n) => n.code === "folder")
      : [];

  const submit = () => {
    if (!current?.bound_digest || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    setRefused(false);
    api
      .installWorkflow({ ...body, consent: true, bound_digest: current.bound_digest })
      .then(
        (wf) => {
          if (requestScope) forgetRequestId(requestScope, defn.id);
          if (onInstalled) onInstalled(wf);
          else navigate(workflowPath(wf.id), { replace: true });
        },
        (e: unknown) => {
          const fresh =
            e instanceof ApiError
              ? (e.record as { preview?: WorkflowPreview } | undefined)?.preview
              : undefined;
          if (fresh) {
            // What it would do changed since it was read: show the new lines, ask again.
            setPreview({ key, data: fresh });
            setError("This changed since you read it. Read it again, then confirm.");
          } else {
            setError(errorWords(e, "Couldn’t set this workflow up."));
            setRefused(e instanceof ApiError && e.status === 409);
          }
        },
      )
      .finally(() => {
        sending.current = false;
        setBusy(false);
      });
  };

  const startOver = () => {
    if (requestScope) forgetRequestId(requestScope, defn.id);
    setRequestId(requestScope ? heldRequestId(requestScope, defn.id) : newRequestId());
    setRefused(false);
    setError("");
  };

  if (needs.length > folderNeed.length)
    return (
      <>
        {renderNeeds ? renderNeeds(needs, recheck) : <WorkflowNeeds needs={needs} />}
        {previewError && (
          <p className={`${auto.hint} ${auto.wordDown}`} role="alert">
            {previewError}
          </p>
        )}
        <div className={`${auto.formActions} ${auto.more}`}>
          {back}
          <button
            type="button"
            className={auto.ghost}
            onClick={recheck}
            disabled={rechecking}
            data-testid="workflow-setup-recheck"
          >
            <RefreshCw size={14} aria-hidden="true" /> {rechecking ? "Checking…" : "Check again"}
          </button>
        </div>
      </>
    );

  return (
    <>
    <form
      className={styles.form}
      data-testid="workflow-setup-form"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <WorkflowFields
        questions={defn.questions}
        values={values}
        disabled={busy}
        kept
        onChange={(name, v) => setValues((s) => ({ ...s, [name]: v }))}
      />

      {mission && (shown?.projects?.length ?? 0) > 0 && (
        <div className={auto.field}>
          <label className={styles.q} htmlFor="wf-project">
            Which project?
          </label>
          <select
            id="wf-project"
            className={auto.control}
            value={projectId || shown?.project?.id || ""}
            disabled={busy}
            onChange={(e) => setProjectId(e.target.value)}
            data-testid="workflow-setup-project"
          >
            {!projectId && !shown?.project?.id && <option value="">Choose a project</option>}
            {(shown?.projects ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.ready ? p.name : `${p.name} (not ready)`}
              </option>
            ))}
          </select>
          <p className={styles.kept}>
            Projects that have the playbook “{defn.mission?.title}” deployed. Nothing is installed:
            the playbook and its team are yours already.
          </p>
        </div>
      )}

      {!fixedFolder && !mission && (
        <div className={auto.field}>
          <span className={styles.q} id="wf-where-label">
            Where should it run?
          </span>
          <Seg
            label="Where should it run?"
            value={where}
            options={[
              { value: "project", label: "A new project" },
              { value: "folder", label: "A folder, no project" },
            ]}
            onChange={setWhere}
            testId="workflow-setup-where"
          />
          {where === "project" ? (
            <p className={auto.hint}>A new project gets its own folder. Nothing else to choose.</p>
          ) : (
            <>
              <button
                type="button"
                className={`${auto.ghost} ${styles.folderPick}`}
                disabled={busy}
                onClick={(e) => setPicking(e.currentTarget)}
                data-testid="workflow-setup-folder"
              >
                <span className={folder ? auto.mono : undefined}>{folder || "Choose a folder"}</span>
              </button>
              <p className={auto.hint}>
                Any folder inside your project folders. The agent works in this folder.
              </p>
            </>
          )}
        </div>
      )}

      {shown?.specialist && (
        <div className={auto.field} data-testid="workflow-setup-specialist">
          <span className={styles.q}>Who does the work?</span>
          {shown.specialist.state === "unavailable" ? (
            <p className={`${auto.hint} ${auto.wordDegraded}`} data-testid="workflow-setup-no-specialist">
              Without the specialist “{shown.specialist.title}”: {shown.specialist.why}. It is set
              up as an automation and a prompt template.
            </p>
          ) : (
            <>
              <label className={styles.checkRow}>
                <input
                  type="checkbox"
                  checked={!noSpecialist}
                  disabled={busy}
                  onChange={(e) => setNoSpecialist(!e.target.checked)}
                  data-testid="workflow-setup-with-specialist"
                />
                Run as the specialist “{shown.specialist.title}”
              </label>
              <p className={styles.kept}>
                Kept on the automation. Another specialist from your pool can be picked there
                afterwards.
              </p>
            </>
          )}
        </div>
      )}

      {complete && shown?.blocks && folderNeed.length === 0 && (
        <div className={auto.field}>
          <h2 className={styles.sub}>What this sets up</h2>
          <WorkflowBlocks blocks={shown.blocks} places label="What this sets up" />
          <p className={styles.kept}>
            Each is an ordinary object. After setup you change it in its own editor.
          </p>
        </div>
      )}

      <div className={auto.field} aria-live="polite">
        <h2 className={styles.sub}>What the automation may do</h2>
        {missing.length > 0 ? (
          <p className={auto.hint} data-testid="workflow-setup-missing">
            Answer “{missing[0].label}” to see what it will do.
          </p>
        ) : noFolder ? (
          <p className={auto.hint} data-testid="workflow-setup-missing">
            Choose a folder to see what it will do.
          </p>
        ) : current && folderNeed.length > 0 ? (
          <WorkflowNeeds needs={folderNeed} />
        ) : shown?.lines ? (
          <ul
            className={`${styles.does} ${current ? "" : styles.doesStale}`}
            data-testid="workflow-setup-lines"
            data-current={current ? "true" : "false"}
          >
            {shown.lines.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        ) : previewError ? (
          <p className={`${auto.hint} ${auto.wordDown}`} role="alert">
            {previewError}
          </p>
        ) : (
          <p className={auto.hint}>Checking…</p>
        )}
        {complete && shown?.lines && previewError && (
          <p className={`${auto.hint} ${auto.wordDown}`} role="alert">
            {previewError}
          </p>
        )}
      </div>

      {!mission && (
      <details className={styles.advanced}>
        <summary data-testid="workflow-setup-advanced">Advanced: agent, first run</summary>
        <div className={styles.advancedBody}>
          {engines.length > 1 && (
            <div className={auto.field}>
              <label className={styles.q} htmlFor="wf-engine">
                Agent
              </label>
              <select
                id="wf-engine"
                className={auto.control}
                value={engine}
                disabled={busy}
                onChange={(e) => setEngine(e.target.value)}
              >
                {engines.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.label}
                  </option>
                ))}
              </select>
            </div>
          )}
          {engines.length === 1 && <p className={auto.hint}>Agent: {engines[0].label}.</p>}
          {defn.first_run && (
            <label className={styles.checkRow}>
              <input
                type="checkbox"
                checked={runNow}
                disabled={busy}
                onChange={(e) => setRunNow(e.target.checked)}
                data-testid="workflow-setup-run-now"
              />
              Run once now, so you see a first result
            </label>
          )}
          <p className={auto.hint}>
            Its instructions and limits can be edited afterwards in Workflows → Automations.
          </p>
        </div>
      </details>
      )}

      {error && (
        <div className={`${auto.notice} ${auto.noticeBad}`} role="alert" data-testid="workflow-setup-error">
          <span>{error}</span>
          {refused && (
            <>
              <span>
                A setup that was already started is listed under Workflows, where it can be
                finished or removed. Starting a new one here leaves it as it is.
              </span>
              <div className={auto.noticeRow}>
                <button
                  type="button"
                  className={auto.ghost}
                  onClick={startOver}
                  data-testid="workflow-setup-restart"
                >
                  Start a new setup
                </button>
              </div>
            </>
          )}
        </div>
      )}

      <div className={auto.formActions}>
        {back}
        <button
          type="submit"
          className={auto.primary}
          disabled={!current?.bound_digest || busy}
          data-testid="workflow-setup-confirm"
        >
          {busy ? "Setting up…" : runNow && defn.first_run ? "Set up and run now" : "Set up"}
        </button>
      </div>
    </form>
      {/* Outside the form: the picker has a form of its own ("Create"), and a submit inside a
          portal still bubbles to its React ancestors. Inside, creating a folder would have
          confirmed the setup with the lines read for the previous folder. */}
      {picking !== false && (
        <FolderPickerModal
          initialPath={folder || undefined}
          title="Where the workflow runs"
          onPick={(p) => {
            setFolder(p);
            setPicking(false);
          }}
          onCancel={() => setPicking(false)}
          returnFocusTo={picking}
        />
      )}
    </>
  );
}

export default function WorkflowSetup() {
  const { definitionId = "" } = useParams();
  const { data, error, loading, reload } = useRead<WorkflowDefinitions>(
    "definitions",
    () => api.workflowDefinitions(),
    "Couldn’t read this workflow.",
  );
  const defn = data?.definitions.find((d) => d.id === definitionId) ?? null;
  return (
    <div className={auto.page} data-testid="workflow-setup-page">
      <div className={auto.stack}>
        <section className={auto.panel} aria-labelledby="workflow-setup-title">
          <div className={auto.head}>
            <div className={auto.headText}>
              <span className={`nj-kicker ${auto.kicker}`}>
                <span className="nj-notch" aria-hidden="true" />
                Workflows // <b>Set up</b>
              </span>
              <h1 id="workflow-setup-title" className={auto.title}>
                {defn?.title ?? "Set up a workflow"}
              </h1>
              {defn && <p className={auto.lede}>{defn.summary}</p>}
            </div>
          </div>
          {error && !data ? (
            <div className={`${auto.notice} ${auto.noticeBad} ${auto.more}`} role="alert">
              <strong>Couldn’t load this workflow</strong>
              <span>{error}. Nothing was changed.</span>
              <div className={auto.noticeRow}>
                <button type="button" className={auto.ghost} onClick={reload} disabled={loading}>
                  <RefreshCw size={14} aria-hidden="true" /> {loading ? "Retrying…" : "Retry"}
                </button>
              </div>
            </div>
          ) : !data ? (
            <p className={`${auto.lede} ${auto.more}`}>Loading…</p>
          ) : !defn ? (
            <div className={auto.empty} data-testid="workflow-setup-unknown">
              <strong>No such workflow</strong>
              <span className={auto.hint}>It may have been renamed or removed in an update.</span>
              <Link className={auto.ghost} to={WORKFLOWS_ADD_PATH}>
                <ArrowLeft size={14} aria-hidden="true" /> Open the gallery
              </Link>
            </div>
          ) : defn.needs && defn.needs.length > 0 ? (
            <>
              <WorkflowNeeds needs={defn.needs} />
              <div className={`${auto.formActions} ${auto.more}`}>
                <Link className={auto.ghost} to={WORKFLOWS_ADD_PATH}>
                  Back
                </Link>
                <button
                  type="button"
                  className={auto.ghost}
                  onClick={reload}
                  disabled={loading}
                  data-testid="workflow-needs-recheck"
                >
                  <RefreshCw size={14} aria-hidden="true" /> {loading ? "Checking…" : "Check again"}
                </button>
              </div>
            </>
          ) : (
            <WorkflowSetupForm key={defn.id} defn={defn} engines={data.engines} />
          )}
        </section>
      </div>
    </div>
  );
}
