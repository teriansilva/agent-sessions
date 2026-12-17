/** Workflows (#2604): jobs BattleLab does for you on a schedule. Two views of one page: **Yours**
 *  (each workflow's state, schedule and latest result, with Run now) and **Add a workflow** (the
 *  bundled ones, each one card that opens its setup form). A failed read says so and offers Retry;
 *  it never shows the empty state. Pause, change and remove are on a workflow's own page. */
import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { FileText, Play, Plus, RefreshCw } from "lucide-react";

import { Led } from "../components/automations/AutomationBits";
import { useNowS } from "../components/automations/useAutomations";
import { WorkflowCards } from "../components/workflows/WorkflowCards";
import { REFRESH_MS, useRead } from "../components/workflows/useWorkflows";
import { api } from "../lib/api";
import { errorWords } from "../lib/automations";
import { sessionPathFromKey } from "../lib/format";
import {
  AUTOMATION_NEW_PATH,
  TEMPLATES_PATH,
  WORKFLOWS_ADD_PATH,
  WORKFLOWS_PATH,
  artifactPath,
  workflowPath,
} from "../lib/routes";
import { resultLine, runState, scheduleLine, statusWord } from "../lib/workflows";
import type { Workflow, WorkflowDefinition, WorkflowDefinitions } from "../types/workflows";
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
  const state = runState(w);
  const warn =
    w.status !== "on" ||
    w.latest?.result_class === "failed" ||
    w.first_run === "uncertain" ||
    (state !== null && state !== "running");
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
        <strong>Couldn’t load the gallery</strong>
        <span>{error}. Your automations are not affected.</span>
        <div className={auto.noticeRow}>
          <button type="button" className={auto.ghost} onClick={reload} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" /> {loading ? "Retrying…" : "Retry"}
          </button>
        </div>
      </div>
    );
  if (!data)
    return (
      <p className={`${auto.lede} ${auto.more}`} data-testid="workflows-gallery-loading">
        Loading the gallery…
      </p>
    );
  return <Gallery definitions={data.definitions} />;
}

const CATEGORY_WORDS: Record<string, string> = {
  research: "Research",
  monitoring: "Monitoring",
  development: "Development",
  "mail-files": "Mail and files",
};

/** The gallery (#2653): every card names the building blocks it sets up. The filter is shown
 *  only when the items span more than one category; "Something else" says that a workflow is
 *  nothing more than those blocks, and links to where each is made by hand. */
function Gallery({ definitions }: { definitions: WorkflowDefinition[] }) {
  const [category, setCategory] = useState("");
  const categories = [...new Set(definitions.map((d) => d.category))];
  const shown = category ? definitions.filter((d) => d.category === category) : definitions;
  return (
    <>
      <p className={`${auto.hint} ${auto.more}`} data-testid="workflows-gallery-lede">
        Ready-made starting points. Each one sets up the building blocks listed on its card.
        Afterwards you change every block in its own editor.
      </p>
      {categories.length > 1 && (
        <div className={styles.filters} role="group" aria-label="Filter by kind of work">
          {["", ...categories].map((c) => (
            <button
              key={c || "all"}
              type="button"
              className={styles.filter}
              aria-pressed={category === c}
              onClick={() => setCategory(c)}
              data-testid={`workflows-filter-${c || "all"}`}
            >
              {c ? (CATEGORY_WORDS[c] ?? c) : "All"}
            </button>
          ))}
        </div>
      )}
      <WorkflowCards definitions={shown} />
      <div className={styles.else} data-testid="workflows-something-else">
        <h2 className={styles.sub}>Something else</h2>
        <p className={auto.hint}>
          Put the blocks together yourself. A workflow is nothing more than these.
        </p>
        <div className={styles.elseActs}>
          <Link className={auto.ghost} to={AUTOMATION_NEW_PATH}>
            <Plus size={14} aria-hidden="true" /> New automation
          </Link>
          <Link className={auto.ghost} to={`${TEMPLATES_PATH}/new`}>
            <FileText size={14} aria-hidden="true" /> New prompt template
          </Link>
        </div>
      </div>
    </>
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
                Workflows // <b>Yours</b>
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
              Gallery
            </Link>
          </nav>
          {add ? <Add /> : <Yours />}
        </section>
      </div>
    </div>
  );
}
