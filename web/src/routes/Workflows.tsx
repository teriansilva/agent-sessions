/** Workflows (#2604): jobs BattleLab does for you on a schedule. Two views of one page: **Yours**
 *  (each workflow's state, schedule and latest result, with Run now) and **Add a workflow** (the
 *  bundled ones, each one card that opens its setup form). A failed read says so and offers Retry;
 *  it never shows the empty state. Pause, change and remove are on a workflow's own page. */
import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Play, Plus, RefreshCw } from "lucide-react";

import { Led } from "../components/automations/AutomationBits";
import { useNowS } from "../components/automations/useAutomations";
import { REFRESH_MS, useRead } from "../components/workflows/useWorkflows";
import { api } from "../lib/api";
import { errorWords } from "../lib/automations";
import { sessionPathFromKey } from "../lib/format";
import {
  WORKFLOWS_ADD_PATH,
  WORKFLOWS_PATH,
  artifactPath,
  workflowPath,
  workflowSetupPath,
} from "../lib/routes";
import { resultLine, scheduleLine, statusWord } from "../lib/workflows";
import type { Workflow, WorkflowDefinitions } from "../types/workflows";
import auto from "../components/automations/automations.module.css";
import styles from "../components/workflows/workflows.module.css";

function Row({
  w,
  nowS,
  onChanged,
}: {
  w: Workflow;
  nowS: number;
  onChanged: (w: Workflow) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { word, tone } = statusWord(w.status);
  const session = w.latest?.session_key ? sessionPathFromKey(w.latest.session_key) : null;
  const warn = w.status !== "on" || w.latest?.result_class === "failed" || w.first_run === "uncertain";
  const line = scheduleLine(w, nowS);
  const result = resultLine(w);
  const run = () => {
    setBusy(true);
    setError("");
    api.workflowAct(w.id, "run").then(onChanged, (e: unknown) =>
      setError(errorWords(e, "Couldn’t start a run.")),
    ).finally(() => setBusy(false));
  };
  return (
    <li className={styles.row} data-testid="workflow-row" data-id={w.id} data-status={w.status}>
      <Link className={styles.rowTitle} to={workflowPath(w.id)} data-testid="workflow-open">
        <Led tone={tone} />
        <span>{w.title}</span>
        <span className={styles.tag} data-testid="workflow-status">
          {word}
        </span>
      </Link>
      <div className={styles.rowActs}>
        {w.status === "on" || w.status === "failing" || w.status === "changed" ? (
          <button
            type="button"
            className={auto.ghost}
            onClick={run}
            disabled={busy}
            data-testid="workflow-run"
          >
            <Play size={14} aria-hidden="true" /> {busy ? "Starting…" : "Run now"}
          </button>
        ) : (
          <Link className={auto.ghost} to={workflowPath(w.id)}>
            {w.state !== "ready" ? "Finish setup" : "Open"}
          </Link>
        )}
      </div>
      {line && (
        <p className={styles.rowLine} data-testid="workflow-schedule">
          {line}
        </p>
      )}
      {(result || session) && (
        <p
          className={`${styles.result} ${warn ? styles.resultWarn : ""}`}
          data-testid="workflow-result"
        >
          {result}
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
          </span>
        </p>
      )}
      {error && (
        <p className={`${styles.rowLine} ${auto.wordDown}`} role="alert">
          {error}
        </p>
      )}
    </li>
  );
}

function Yours() {
  const nowS = useNowS();
  const { data, error, loading, reload, set } = useRead(
    "list",
    () => api.workflows(),
    "Couldn’t read your workflows.",
    REFRESH_MS,
  );
  const list = data?.workflows ?? null;
  if (error && !list)
    return (
      <div className={`${auto.notice} ${auto.noticeBad} ${auto.more}`} role="alert" data-testid="workflows-error">
        <strong>Couldn’t load your workflows</strong>
        <span>{error}. Nothing was changed, and their schedules keep running.</span>
        <div className={auto.noticeRow}>
          <button type="button" className={auto.ghost} onClick={reload} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" /> {loading ? "Retrying…" : "Retry"}
          </button>
        </div>
      </div>
    );
  if (list === null)
    return (
      <p className={`${auto.lede} ${auto.more}`} data-testid="workflows-loading">
        Loading your workflows…
      </p>
    );
  if (list.length === 0)
    return (
      <div className={auto.empty} data-testid="workflows-empty">
        <strong>No workflows yet</strong>
        <span className={auto.hint}>
          A workflow does one job for you on a schedule. Pick one, answer a few questions, and see a
          first result.
        </span>
        <Link to={WORKFLOWS_ADD_PATH} className={auto.primary} data-testid="workflows-empty-add">
          <Plus size={15} aria-hidden="true" /> Add a workflow
        </Link>
      </div>
    );
  return (
    <ul className={styles.rows} aria-label="Your workflows">
      {list.map((w) => (
        <Row
          key={w.id}
          w={w}
          nowS={nowS}
          onChanged={(next) =>
            set({ workflows: list.map((x) => (x.id === next.id ? { ...x, ...next } : x)) })
          }
        />
      ))}
    </ul>
  );
}

function Add() {
  const { data, error, loading, reload } = useRead<WorkflowDefinitions>(
    "definitions",
    () => api.workflowDefinitions(),
    "Couldn’t read the workflows.",
  );
  if (error && !data)
    return (
      <div className={`${auto.notice} ${auto.noticeBad} ${auto.more}`} role="alert" data-testid="workflows-error">
        <strong>Couldn’t load the workflows to add</strong>
        <span>{error}.</span>
        <div className={auto.noticeRow}>
          <button type="button" className={auto.ghost} onClick={reload} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" /> {loading ? "Retrying…" : "Retry"}
          </button>
        </div>
      </div>
    );
  if (!data) return <p className={`${auto.lede} ${auto.more}`}>Loading…</p>;
  return (
    <ul className={styles.cards} aria-label="Workflows to add">
      {data.definitions.map((d) => {
        const ready = !(d.needs && d.needs.length);
        return (
          <li key={d.id}>
            <Link
              className={styles.card}
              to={workflowSetupPath(d.id)}
              data-testid="workflow-card"
              data-id={d.id}
            >
              <h2 className={styles.cardTitle}>{d.title}</h2>
              <p className={styles.cardText}>{d.summary}</p>
              <span className={styles.cardMeta}>
                <span className={styles.tag}>{d.runs_as === "mission" ? "Mission" : "Session"}</span>
                <span className={ready ? auto.wordUp : auto.wordDegraded} data-testid="workflow-card-ready">
                  {ready ? "Ready to set up" : "Needs setup first"}
                </span>
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

export default function Workflows() {
  const [params] = useSearchParams();
  const add = params.get("view") === "add";
  return (
    <div className={auto.page} data-testid="workflows-page">
      <div className={auto.stack}>
        <section className={auto.panel} aria-labelledby="workflows-title">
          <div className={auto.head}>
            <div className={auto.headText}>
              <span className={`nj-kicker ${auto.kicker}`}>
                <span className="nj-notch" aria-hidden="true" />
                Library // <b>Workflows</b>
              </span>
              <h1 id="workflows-title" className={auto.title}>
                Workflows
              </h1>
              <p className={auto.lede}>
                Jobs BattleLab does for you on a schedule: an agent runs, and you get the result
                here. Pick one, answer a few questions, confirm once.
              </p>
            </div>
          </div>
          <nav className={styles.views} aria-label="Workflow views">
            <Link
              className={styles.view}
              to={WORKFLOWS_PATH}
              aria-current={add ? undefined : "page"}
              data-testid="workflows-view-yours"
            >
              Yours
            </Link>
            <Link
              className={styles.view}
              to={WORKFLOWS_ADD_PATH}
              aria-current={add ? "page" : undefined}
              data-testid="workflows-view-add"
            >
              Add a workflow
            </Link>
          </nav>
          {add ? <Add /> : <Yours />}
        </section>
      </div>
    </div>
  );
}
