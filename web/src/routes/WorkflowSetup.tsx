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
import { errorMessage } from "../lib/automations";
import { rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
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
  backLabel,
  onInstalled,
  renderNeeds,
  requestScope,
  folder: fixedFolder,
}: {
  defn: WorkflowDefinition;
  engines: WorkflowEngine[];
  /** Where Back goes. Without it: the Workflows page's list of workflows to add. */
  onBack?: () => void;
  /** The Back button's words. Without it: "Back". */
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
  const t = useT();
  const navigate = useNavigate();
  const backWords = backLabel ?? t("workflows.common.back");
  const back = onBack ? (
    <button type="button" className={auto.ghost} onClick={onBack} data-testid="workflow-setup-back">
      {backWords}
    </button>
  ) : (
    <Link className={auto.ghost} to={WORKFLOWS_ADD_PATH}>
      {backWords}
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
  const [previewError, setPreviewError] = useState<Said>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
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
          setPreviewError(errorMessage(e, keep("workflows.setup.checkFailed")));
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
            setError(keep("workflows.setup.changed"));
          } else {
            setError(errorMessage(e, keep("workflows.setup.installFailed")));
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
            {said(t, previewError)}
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
            <RefreshCw size={14} aria-hidden="true" />{" "}
            {rechecking ? t("workflows.common.checking") : t("workflows.common.checkAgain")}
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
            {t("workflows.setup.whichProject")}
          </label>
          <select
            id="wf-project"
            className={auto.control}
            value={projectId || shown?.project?.id || ""}
            disabled={busy}
            onChange={(e) => setProjectId(e.target.value)}
            data-testid="workflow-setup-project"
          >
            {!projectId && !shown?.project?.id && <option value="">{t("workflows.setup.chooseProject")}</option>}
            {(shown?.projects ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.ready ? p.name : t("workflows.setup.notReady", { name: p.name })}
              </option>
            ))}
          </select>
          <p className={styles.kept}>
            {t("workflows.setup.projectsHint", { title: defn.mission?.title ?? "" })}
          </p>
        </div>
      )}

      {!fixedFolder && !mission && (
        <div className={auto.field}>
          <span className={styles.q} id="wf-where-label">
            {t("workflows.setup.where")}
          </span>
          <Seg
            label={t("workflows.setup.where")}
            value={where}
            options={[
              { value: "project", label: t("workflows.setup.whereProject") },
              { value: "folder", label: t("workflows.setup.whereFolder") },
            ]}
            onChange={setWhere}
            testId="workflow-setup-where"
          />
          {where === "project" ? (
            <p className={auto.hint}>{t("workflows.setup.projectHint")}</p>
          ) : (
            <>
              <button
                type="button"
                className={`${auto.ghost} ${styles.folderPick}`}
                disabled={busy}
                onClick={(e) => setPicking(e.currentTarget)}
                data-testid="workflow-setup-folder"
              >
                <span className={folder ? auto.mono : undefined}>{folder || t("workflows.setup.chooseFolder")}</span>
              </button>
              <p className={auto.hint}>{t("workflows.setup.folderHint")}</p>
            </>
          )}
        </div>
      )}

      {shown?.specialist && (
        <div className={auto.field} data-testid="workflow-setup-specialist">
          <span className={styles.q}>{t("workflows.setup.who")}</span>
          {shown.specialist.state === "unavailable" ? (
            <p className={`${auto.hint} ${auto.wordDegraded}`} data-testid="workflow-setup-no-specialist">
              {t("workflows.setup.noSpecialist", { title: shown.specialist.title, why: shown.specialist.why })}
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
                {t("workflows.setup.asSpecialist", { title: shown.specialist.title })}
              </label>
              <p className={styles.kept}>{t("workflows.setup.specialistKept")}</p>
            </>
          )}
        </div>
      )}

      {complete && shown?.blocks && folderNeed.length === 0 && (
        <div className={auto.field}>
          <h2 className={styles.sub}>{t("workflows.setup.setsUp")}</h2>
          <WorkflowBlocks blocks={shown.blocks} places label={t("workflows.setup.setsUp")} />
          <p className={styles.kept}>{t("workflows.setup.setsUpHint")}</p>
        </div>
      )}

      <div className={auto.field} aria-live="polite">
        <h2 className={styles.sub}>{t("workflows.setup.may")}</h2>
        {missing.length > 0 ? (
          <p className={auto.hint} data-testid="workflow-setup-missing">
            {t("workflows.setup.answerFirst", { label: missing[0].label })}
          </p>
        ) : noFolder ? (
          <p className={auto.hint} data-testid="workflow-setup-missing">
            {t("workflows.setup.folderFirst")}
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
            {said(t, previewError)}
          </p>
        ) : (
          <p className={auto.hint}>{t("workflows.common.checking")}</p>
        )}
        {complete && shown?.lines && previewError && (
          <p className={`${auto.hint} ${auto.wordDown}`} role="alert">
            {said(t, previewError)}
          </p>
        )}
      </div>

      {!mission && (
      <details className={styles.advanced}>
        <summary data-testid="workflow-setup-advanced">{t("workflows.setup.advanced")}</summary>
        <div className={styles.advancedBody}>
          {engines.length > 1 && (
            <div className={auto.field}>
              <label className={styles.q} htmlFor="wf-engine">
                {t("workflows.setup.agent")}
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
          {engines.length === 1 && <p className={auto.hint}>{t("workflows.setup.agentOnly", { label: engines[0].label })}</p>}
          {defn.first_run && (
            <label className={styles.checkRow}>
              <input
                type="checkbox"
                checked={runNow}
                disabled={busy}
                onChange={(e) => setRunNow(e.target.checked)}
                data-testid="workflow-setup-run-now"
              />
              {t("workflows.setup.runNow")}
            </label>
          )}
          <p className={auto.hint}>{t("workflows.setup.editLater")}</p>
        </div>
      </details>
      )}

      {error && (
        <div className={`${auto.notice} ${auto.noticeBad}`} role="alert" data-testid="workflow-setup-error">
          <span>{said(t, error)}</span>
          {refused && (
            <>
              <span>{t("workflows.setup.refusedHint")}</span>
              <div className={auto.noticeRow}>
                <button
                  type="button"
                  className={auto.ghost}
                  onClick={startOver}
                  data-testid="workflow-setup-restart"
                >
                  {t("workflows.setup.restart")}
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
          {busy
            ? t("workflows.setup.settingUp")
            : runNow && defn.first_run
              ? t("workflows.setup.setUpAndRun")
              : t("workflows.setup.setUp")}
        </button>
      </div>
    </form>
      {/* Outside the form: the picker has a form of its own ("Create"), and a submit inside a
          portal still bubbles to its React ancestors. Inside, creating a folder would have
          confirmed the setup with the lines read for the previous folder. */}
      {picking !== false && (
        <FolderPickerModal
          initialPath={folder || undefined}
          title={t("workflows.setup.folderTitle")}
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
  const t = useT();
  const { definitionId = "" } = useParams();
  const { data, error, loading, reload } = useRead<WorkflowDefinitions>(
    "definitions",
    () => api.workflowDefinitions(),
    keep("workflows.setup.readFailed"),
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
                {rich(t("workflows.detail.kicker"), [(x) => <b>{x}</b>])}
              </span>
              <h1 id="workflow-setup-title" className={auto.title}>
                {defn?.title ?? t("workflows.setup.title")}
              </h1>
              {defn && <p className={auto.lede}>{defn.summary}</p>}
            </div>
          </div>
          {error && !data ? (
            <div className={`${auto.notice} ${auto.noticeBad} ${auto.more}`} role="alert">
              <strong>{t("workflows.setup.loadFailed")}</strong>
              <span>{t("workflows.setup.loadFailedBody", { error })}</span>
              <div className={auto.noticeRow}>
                <button type="button" className={auto.ghost} onClick={reload} disabled={loading}>
                  <RefreshCw size={14} aria-hidden="true" /> {loading ? t("workflows.common.retrying") : t("workflows.common.retry")}
                </button>
              </div>
            </div>
          ) : !data ? (
            <p className={`${auto.lede} ${auto.more}`}>{t("workflows.common.loading")}</p>
          ) : !defn ? (
            <div className={auto.empty} data-testid="workflow-setup-unknown">
              <strong>{t("workflows.setup.unknown")}</strong>
              <span className={auto.hint}>{t("workflows.setup.unknownHint")}</span>
              <Link className={auto.ghost} to={WORKFLOWS_ADD_PATH}>
                <ArrowLeft size={14} aria-hidden="true" /> {t("workflows.setup.openGallery")}
              </Link>
            </div>
          ) : defn.needs && defn.needs.length > 0 ? (
            <>
              <WorkflowNeeds needs={defn.needs} />
              <div className={`${auto.formActions} ${auto.more}`}>
                <Link className={auto.ghost} to={WORKFLOWS_ADD_PATH}>
                  {t("workflows.common.back")}
                </Link>
                <button
                  type="button"
                  className={auto.ghost}
                  onClick={reload}
                  disabled={loading}
                  data-testid="workflow-needs-recheck"
                >
                  <RefreshCw size={14} aria-hidden="true" />{" "}
                  {loading ? t("workflows.common.checking") : t("workflows.common.checkAgain")}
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
