/** One workflow (#2604): what it is doing, its latest result and the few things to do with it.
 *
 *  A setup that stopped part-way lists what exists and offers Continue (nothing is made twice). A
 *  first run BattleLab can't account for is said plainly and never started again by itself. A part
 *  edited in Library → Automations is named; when that edit lets a run do more, new runs wait for
 *  Confirm, which sends the digest of the lines shown here. Changing an answer goes through a
 *  no-write preview and the same kind of confirmation as setup. Remove says what goes and what
 *  stays: the schedule goes; the project, its files, sessions and reports stay, and a run in
 *  progress is not stopped. */
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, Pause, Play, RefreshCw, Trash2 } from "lucide-react";

import { Led } from "../components/automations/AutomationBits";
import { useNowS } from "../components/automations/useAutomations";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import { WorkflowFields } from "../components/workflows/WorkflowFields";
import { REFRESH_MS, useRead } from "../components/workflows/useWorkflows";
import { ApiError, api } from "../lib/api";
import { errorWords } from "../lib/automations";
import { sessionPathFromKey } from "../lib/format";
import { TEMPLATES_PATH, WORKFLOWS_PATH, artifactPath, automationPath } from "../lib/routes";
import { answersBody, initialAnswers, missingAnswers, resultLine, runState, scheduleLine, statusWord } from "../lib/workflows";
import type { Workflow, WorkflowChangePreview, WorkflowRemoved } from "../types/workflows";
import auto from "../components/automations/automations.module.css";
import styles from "../components/workflows/workflows.module.css";

const PART_TONE = { done: "up", started: "degraded", todo: "idle", skipped: "idle" } as const;
const PART_WORD = {
  done: "created",
  started: "started, not confirmed",
  todo: "not created yet",
  skipped: "not needed",
};

function ChangeForm({ w, onSaved }: { w: Workflow; onSaved: (w: Workflow) => void }) {
  const defn = w.definition!;
  const start = useMemo(() => initialAnswers(defn, w.answers), [defn, w.answers]);
  const [values, setValues] = useState(start);
  const [preview, setPreview] = useState<{ key: string; data: WorkflowChangePreview } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const answers = answersBody(defn, values);
  const key = JSON.stringify(answers);
  const dirty = key !== JSON.stringify(answersBody(defn, start));
  const complete = missingAnswers(defn, values).length === 0;

  useEffect(() => {
    if (!dirty || !complete) return;
    const ctl = new AbortController();
    const timer = window.setTimeout(() => {
      api.previewWorkflowChange(w.id, answers, ctl.signal).then(
        (data) => {
          setPreview({ key, data });
          setError("");
        },
        (e: unknown) => {
          if (!ctl.signal.aborted) setError(errorWords(e, "Couldn’t check this change."));
        },
      );
    }, 350);
    return () => {
      window.clearTimeout(timer);
      ctl.abort();
    };
    // `key` is `answers` as text.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, dirty, complete, w.id]);

  const current = dirty && complete && preview?.key === key ? preview.data : null;
  const save = () => {
    if (!current || busy) return;
    setBusy(true);
    setError("");
    api.changeWorkflow(w.id, answers, current.bound_digest).then(
      (next) => {
        setPreview(null);
        onSaved(next);
      },
      (e: unknown) => {
        const fresh =
          e instanceof ApiError
            ? (e.record as { preview?: WorkflowChangePreview } | undefined)?.preview
            : undefined;
        if (fresh) {
          setPreview({ key, data: fresh });
          setError("This changed since you read it. Read it again, then save.");
        } else setError(errorWords(e, "Couldn’t save this change."));
      },
    ).finally(() => setBusy(false));
  };

  return (
    <form
      className={styles.form}
      data-testid="workflow-change-form"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <WorkflowFields
        questions={defn.questions}
        values={values}
        disabled={busy}
        onChange={(name, v) => setValues((s) => ({ ...s, [name]: v }))}
      />
      {dirty && complete && (
        <div className={auto.field} aria-live="polite">
          <h3 className={styles.sub}>What it will do after this change</h3>
          {current ? (
            <ul className={styles.does} data-testid="workflow-change-lines">
              {current.lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          ) : (
            <p className={auto.hint}>Checking…</p>
          )}
        </div>
      )}
      {error && (
        <div className={`${auto.notice} ${auto.noticeBad}`} role="alert">
          <span>{error}</span>
        </div>
      )}
      <div className={auto.formActions}>
        <button
          type="button"
          className={auto.ghost}
          disabled={!dirty || busy}
          onClick={() => setValues(start)}
        >
          Discard
        </button>
        <button
          type="submit"
          className={auto.primary}
          disabled={!current || busy}
          data-testid="workflow-change-save"
        >
          {busy ? "Saving…" : "Save change"}
        </button>
      </div>
    </form>
  );
}

export default function WorkflowDetail() {
  const { workflowId = "" } = useParams();
  const navigate = useNavigate();
  const nowS = useNowS();
  const { data: w, error, loading, reload, set } = useRead<Workflow>(
    workflowId,
    () => api.workflow(workflowId),
    "Couldn’t read this workflow.",
    REFRESH_MS,
  );
  const [busy, setBusy] = useState("");
  const [actError, setActError] = useState("");
  const [removing, setRemoving] = useState<HTMLElement | null | false>(false);
  const [leaveUncertain, setLeaveUncertain] = useState(false);

  // A setup another request is still running finishes by itself: look again sooner than the
  // page's own refresh until it has.
  const waiting = w?.state === "installing" && w.in_progress;
  useEffect(() => {
    if (!waiting) return;
    const id = window.setTimeout(reload, 2000);
    return () => window.clearTimeout(id);
  }, [waiting, reload, w]);

  const act = (name: string, call: () => Promise<Workflow>, fallback: string) => {
    setBusy(name);
    setActError("");
    call().then(set, (e: unknown) => setActError(errorWords(e, fallback))).finally(() => setBusy(""));
  };
  const remove = () => {
    setBusy("remove");
    setActError("");
    api.removeWorkflow(workflowId).then(
      (r: WorkflowRemoved) =>
        navigate(WORKFLOWS_PATH, {
          replace: true,
          state: r.active_session ? { keptSession: r.active_session } : undefined,
        }),
      (e: unknown) => {
        setRemoving(false);
        setActError(errorWords(e, "Couldn’t remove this workflow."));
        reload();
      },
    ).finally(() => setBusy(""));
  };

  const status = w ? statusWord(w.status) : null;
  const session = w?.latest?.session_key ? sessionPathFromKey(w.latest.session_key) : null;
  const state = w ? runState(w) : null;
  const running = state === "running" || state === "asked";
  const ready = w?.state === "ready";
  const drift = w?.drift ?? null;

  return (
    <div className={auto.page} data-testid="workflow-page" data-status={w?.status}>
      <div className={auto.stack}>
        <section className={auto.panel} aria-labelledby="workflow-title">
          <div className={auto.head}>
            <div className={auto.headText}>
              <span className={`nj-kicker ${auto.kicker}`}>
                <span className="nj-notch" aria-hidden="true" />
                <Link className={auto.link} to={WORKFLOWS_PATH}>
                  Workflows
                </Link>{" "}
                // <b>{status?.word ?? "…"}</b>
              </span>
              <h1 id="workflow-title" className={auto.title}>
                {w?.title ?? "Workflow"}
              </h1>
              {w && ready && (
                <p className={auto.lede} data-testid="workflow-schedule">
                  <Led tone={status!.tone} /> {scheduleLine(w, nowS) || status!.word}
                </p>
              )}
            </div>
            {w && ready && !drift?.missing && (
              <div className={auto.headActions}>
                {w.status === "paused" || w.status === "off" ? (
                  <button
                    type="button"
                    className={auto.ghost}
                    disabled={!!busy || w.status === "off"}
                    onClick={() => act("resume", () => api.workflowAct(w.id, "resume"), "Couldn’t resume it.")}
                    data-testid="workflow-resume"
                  >
                    <Play size={14} aria-hidden="true" /> Resume
                  </button>
                ) : (
                  <button
                    type="button"
                    className={auto.ghost}
                    disabled={!!busy || w.status === "needs_confirm"}
                    onClick={() => act("pause", () => api.workflowAct(w.id, "pause"), "Couldn’t pause it.")}
                    data-testid="workflow-pause"
                  >
                    <Pause size={14} aria-hidden="true" /> Pause
                  </button>
                )}
                <button
                  type="button"
                  className={auto.primary}
                  disabled={!!busy || w.status === "needs_confirm" || w.status === "off"}
                  onClick={() => act("run", () => api.workflowAct(w.id, "run"), "Couldn’t start a run.")}
                  data-testid="workflow-run"
                >
                  <Play size={14} aria-hidden="true" /> {busy === "run" ? "Starting…" : "Run now"}
                </button>
              </div>
            )}
          </div>

          {error && !w ? (
            <div className={`${auto.notice} ${auto.noticeBad} ${auto.more}`} role="alert" data-testid="workflow-error">
              <strong>Couldn’t load this workflow</strong>
              <span>{error}. Nothing was changed.</span>
              <div className={auto.noticeRow}>
                <button type="button" className={auto.ghost} onClick={reload} disabled={loading}>
                  <RefreshCw size={14} aria-hidden="true" /> {loading ? "Retrying…" : "Retry"}
                </button>
                <Link className={auto.ghost} to={WORKFLOWS_PATH}>
                  <ArrowLeft size={14} aria-hidden="true" /> All workflows
                </Link>
              </div>
            </div>
          ) : !w ? (
            <p className={`${auto.lede} ${auto.more}`}>Loading…</p>
          ) : (
            <div className={styles.form}>
              {actError && (
                <div className={`${auto.notice} ${auto.noticeBad}`} role="alert" data-testid="workflow-act-error">
                  <span>{actError}</span>
                </div>
              )}

              {!ready && (
                <div className={auto.field} data-testid="workflow-unfinished">
                  <h2 className={styles.sub}>Setup did not finish</h2>
                  <ul className={styles.parts}>
                    {(w.parts ?? []).map((p) => (
                      <li key={p.step} data-step={p.step} data-state={p.state}>
                        <Led tone={PART_TONE[p.state]} />
                        <span>
                          {p.label}: {PART_WORD[p.state]}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <p className={auto.hint}>
                    {waiting
                      ? "Setup is still running. This page updates by itself."
                      : w.error
                        ? `${w.error}. Continue picks up where it stopped; nothing is created twice.`
                        : "Setup stopped before it finished. Continue picks up where it stopped; nothing is created twice."}
                  </p>
                  <div className={auto.formActions}>
                    <button
                      type="button"
                      className={auto.ghost}
                      disabled={!!busy || !!waiting}
                      onClick={(e) => setRemoving(e.currentTarget)}
                      data-testid="workflow-remove"
                    >
                      <Trash2 size={14} aria-hidden="true" /> Remove
                    </button>
                    <button
                      type="button"
                      className={auto.primary}
                      disabled={!!busy || !!waiting}
                      onClick={() =>
                        act("continue", () => api.workflowAct(w.id, "continue"), "Couldn’t continue the setup.")
                      }
                      data-testid="workflow-continue"
                    >
                      {busy === "continue" ? "Continuing…" : "Continue setup"}
                    </button>
                  </div>
                </div>
              )}

              {ready && drift && (
                <div className={`${auto.notice} ${auto.noticeWarn}`} data-testid="workflow-drift">
                  <strong>{drift.missing ? "Its automation is gone" : "Changed outside this page"}</strong>
                  <span>{drift.detail}</span>
                  {drift.confirm && (
                    <span>
                      New runs are paused until you confirm, because the change lets a run do
                      something you have not agreed to.
                    </span>
                  )}
                  {drift.lines && (
                    <>
                      <span className={styles.sub}>What it will do now</span>
                      <ul className={styles.does} data-testid="workflow-drift-lines">
                        {drift.lines.map((l) => (
                          <li key={l}>{l}</li>
                        ))}
                      </ul>
                    </>
                  )}
                  <div className={auto.noticeRow}>
                    {w.automation_id && !drift.missing && (
                      <Link className={auto.ghost} to={automationPath(w.automation_id)}>
                        Open the automation
                      </Link>
                    )}
                    {drift.scope_digest && !drift.missing && (
                      <button
                        type="button"
                        className={auto.primary}
                        disabled={!!busy}
                        onClick={() =>
                          act("confirm", () => api.confirmWorkflow(w.id, drift.scope_digest!), "Couldn’t confirm it.")
                        }
                        data-testid="workflow-confirm"
                      >
                        {busy === "confirm" ? "Confirming…" : "Confirm"}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {ready && w.first_run === "uncertain" && !w.latest && !leaveUncertain && (
                <div className={`${auto.notice} ${auto.noticeWarn}`} data-testid="workflow-uncertain">
                  <strong>The first run may have started</strong>
                  <span>
                    BattleLab was restarted while it started the first run and found no record of
                    it. It was not started again. The schedule is on.
                  </span>
                  <div className={auto.noticeRow}>
                    {w.automation_id && (
                      <Link className={auto.ghost} to={automationPath(w.automation_id)}>
                        Open this workflow’s runs
                      </Link>
                    )}
                    <button type="button" className={auto.ghost} onClick={() => setLeaveUncertain(true)}>
                      Leave it
                    </button>
                  </div>
                </div>
              )}

              {ready && !drift?.missing && (
                <div className={auto.field}>
                  <h2 className={styles.sub}>Latest result</h2>
                  <p
                    className={`${styles.result} ${w.latest?.result_class === "failed" || (state && state !== "running") ? styles.resultWarn : ""}`}
                    data-testid="workflow-result"
                    data-run={state ?? ""}
                  >
                    {w.latest || w.first_run ? resultLine({ ...w, drift: null }) : "No run yet."}
                    <span className={styles.resultLinks}>
                      {w.latest?.artifact && (
                        <Link className={styles.inlineLink} to={artifactPath(w.latest.artifact.id)}>
                          Open report
                        </Link>
                      )}
                      {session && (
                        <Link className={styles.inlineLink} to={session}>
                          Open session
                        </Link>
                      )}
                      {w.automation_id && (
                        <Link className={styles.inlineLink} to={automationPath(w.automation_id)}>
                          All runs
                        </Link>
                      )}
                    </span>
                  </p>
                  {(state === "asked" || state === "refused") && (
                    <p className={auto.hint} data-testid="workflow-request-help">
                      {state === "asked"
                        ? `Open the session to answer. A request nobody answers within ${w.latest?.request_wait_minutes ?? 10} minutes is refused, and the run ends there.`
                        : "Choose Run now while you are here, then answer its requests in the session."}{" "}
                      When a request offers an “always” answer for this project, choosing it lets
                      later runs use that tool without asking.
                    </p>
                  )}
                  {state === "failed" && (
                    <p className={auto.hint} data-testid="workflow-failed-help">
                      Once the agent can work again (after a usage limit resets, or after you
                      sign it in again), choose Run now. The next scheduled run starts either way.
                    </p>
                  )}
                  <p className={auto.hint}>
                    {w.files ? (
                      <span data-testid="workflow-where">
                        Runs in <span className={auto.mono}>{w.folder}</span> (no project). Its
                        files are in <span className={auto.mono}>{w.files}/</span>.
                      </span>
                    ) : (
                      <>
                        Files are in <span className={auto.mono}>{w.folder}</span>.
                      </>
                    )}{" "}
                    At most{" "}
                    {w.limits.max_runs_per_day} runs a day; a run is stopped after{" "}
                    {w.limits.max_run_minutes} minutes; it pauses after {w.limits.pause_after_failures}{" "}
                    failures in a row.
                  </p>
                </div>
              )}

              {ready && w.template_id && w.automation_id && (
                <div className={auto.field} data-testid="workflow-blocks">
                  <h2 className={styles.sub}>Building blocks</h2>
                  <p className={auto.hint}>
                    This workflow is an automation and a prompt template. Each is yours to change in its own place. After
                    you save a change to the template, the automation waits for your approval before its next run.
                  </p>
                  <div className={auto.formActions}>
                    <Link className={auto.ghost} to={automationPath(w.automation_id)}>
                      Open automation
                    </Link>
                    <Link className={auto.ghost} to={`${TEMPLATES_PATH}/${encodeURIComponent(w.template_id)}`}>
                      Open prompt template
                    </Link>
                  </div>
                </div>
              )}

              {ready && w.definition && !drift && (
                <div className={auto.field}>
                  <h2 className={styles.sub}>Change</h2>
                  {w.change_here === false ? (
                    <p className={auto.hint} data-testid="workflow-change-elsewhere">
                      It was changed in its own editors and no longer fits this form. Change it in{" "}
                      {w.automation_id ? (
                        <Link className={styles.inlineLink} to={automationPath(w.automation_id)}>
                          its automation
                        </Link>
                      ) : (
                        "its automation"
                      )}
                      .
                    </p>
                  ) : (
                    <ChangeForm key={JSON.stringify(w.answers)} w={w} onSaved={set} />
                  )}
                </div>
              )}

              {ready && (
                <div className={auto.formActions}>
                  <button
                    type="button"
                    className={auto.ghost}
                    disabled={!!busy}
                    onClick={(e) => setRemoving(e.currentTarget)}
                    data-testid="workflow-remove"
                  >
                    <Trash2 size={14} aria-hidden="true" /> Remove workflow
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
      </div>
      {removing !== false && w && (
        <ConfirmDialog
          tag="Remove workflow"
          title={w.title}
          confirmLabel={busy === "remove" ? "Removing…" : "Remove workflow"}
          danger
          busy={busy === "remove"}
          onCancel={() => setRemoving(false)}
          onConfirm={remove}
          returnFocusTo={removing}
          markers={{
            dialog: { "data-testid": "workflow-remove-dialog" },
            confirm: { "data-testid": "workflow-remove-confirm" },
          }}
        >
          <ul className={styles.parts}>
            <li>
              <Led tone="idle" />
              <span>Removed: its schedule and its instructions. No new runs start.</span>
            </li>
            {running && (
              <li data-testid="workflow-remove-running">
                <Led tone="degraded" />
                <span>
                  A run is in progress. Its session keeps running and is kept.{" "}
                  {session && (
                    <Link className={styles.inlineLink} to={session}>
                      Open the session to stop it
                    </Link>
                  )}
                </span>
              </li>
            )}
            <li>
              <Led tone="up" />
              <span>
                {w.files
                  ? "Kept: the folder and everything in it, its sessions and its reports."
                  : "Kept: its project, its folder and files, its sessions and its reports."}
              </span>
            </li>
          </ul>
        </ConfirmDialog>
      )}
    </div>
  );
}
