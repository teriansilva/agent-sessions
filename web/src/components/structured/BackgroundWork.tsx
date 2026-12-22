/** Background task observations (#1461), separate from an interruptible agent-owned turn: the
 *  rows and notices the background strip (#1726, `BackgroundStrip.tsx`) shows.
 *  Native reports are inert text. Clocks mean time since observation, never measured work. */
import { useBrand } from "../../app/brand";
import { humanDuration } from "../../lib/format";
import { t as tr } from "../../lib/i18n/runtime";
import { useT } from "../../lib/i18n/useT";
import type { StructuredBackgroundTask } from "../../types/api";
import pane from "./StructuredPane.module.css";
import styles from "./BackgroundWork.module.css";

const observedFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium", timeStyle: "medium",
});

function observedTime(epoch: number | null) {
  if (epoch === null || !Number.isFinite(epoch) || epoch < 0) return null;
  const date = new Date(epoch * 1000);
  if (!Number.isFinite(date.getTime())) return null;
  return { iso: date.toISOString(), label: observedFormat.format(date) };
}

/** The states the worker reports (`native_protocol`: running, uncertain and the terminal ones). A
 *  state the client sent that BattleLab doesn't know reads as sent, capitalised. */
const STATE_LABELS: Record<string, string> = {
  running: "structuredRail.task.state.running",
  uncertain: "structuredRail.task.state.uncertain",
  completed: "structuredRail.task.state.completed",
  failed: "structuredRail.task.state.failed",
  stopped: "structuredRail.task.state.stopped",
  killed: "structuredRail.task.state.killed",
  ended: "structuredRail.task.state.ended",
};

function statusLabel(state: string) {
  if (!state) return tr("structuredRail.task.unknown");
  const id = Object.hasOwn(STATE_LABELS, state) ? STATE_LABELS[state] : undefined;
  return id ? tr(id) : state[0].toUpperCase() + state.slice(1).replace(/_/g, " ");
}

/** A process the agent started (#1724, the process floor): program name and pid, and when it
 *  started. Never its command line. */
export function ProcessRow({ task, now }: { task: StructuredBackgroundTask; now: number }) {
  const t = useT();
  const started = observedTime(task.started_at);
  return (
    <article className={`${styles.task} ${styles.process}`} data-testid="structured-background-process"
      data-state={task.state}>
      <div className={styles.heading}>
        <b className={styles.title}>{t("structuredRail.process.title", { comm: task.comm, pid: String(task.pid) })}</b>
        <span className={styles.status}>
          <span className={`${pane.led} ${pane.ledUp}`} aria-hidden="true" />
          {t("structuredRail.process.kind")}
        </span>
      </div>
      {started && task.started_at !== null && <p className={styles.elapsed} aria-hidden="true">
        {t("structuredRail.process.startedAgo", { duration: humanDuration(Math.max(0, now - task.started_at)) })}
      </p>}
      <details className={styles.details}>
        <summary>{t("structuredRail.task.details")}</summary>
        <dl className={styles.facts}>
          <dt>{t("structuredRail.process.program")}</dt><dd>{task.comm}</dd>
          <dt>{t("structuredRail.process.pid")}</dt><dd>{task.pid}</dd>
          {started && <><dt>{t("structuredRail.process.started")}</dt><dd><time dateTime={started.iso}>{started.label}</time></dd></>}
        </dl>
      </details>
    </article>
  );
}

/** One engine-reported task (#1461), shared with the background strip (#1726). */
export function TaskRow({ task, now }: { task: StructuredBackgroundTask; now: number }) {
  const t = useT();
  const first = observedTime(task.started_at);
  const last = observedTime(task.updated_at);
  const report = task.summary || (task.last_tool_name ? t("structuredRail.task.lastToolReport", { tool: task.last_tool_name }) : null);
  return (
    <article className={styles.task} data-testid="structured-background-task" data-state={task.state}>
      <div className={styles.heading}>
        <b className={styles.title}>{task.description || t("structuredRail.task.fallback")}</b>
        <span className={styles.status}>
          <span className={`${pane.led} ${task.state === "running" ? pane.ledUp : pane.ledIdle}`} aria-hidden="true" />
          {statusLabel(task.state)}
        </span>
      </div>
      {/* Seconds changing inside the live transcript should never repeat an announcement.
          Accessible, stable observation times remain inspectable in Details. */}
      {first && task.started_at !== null && <p className={styles.elapsed} aria-hidden="true">
        {last && task.updated_at !== null
          ? t("structuredRail.task.sinceUpdated", {
              since: humanDuration(Math.max(0, now - task.started_at)),
              updated: humanDuration(Math.max(0, now - task.updated_at)),
            })
          : t("structuredRail.task.since", { since: humanDuration(Math.max(0, now - task.started_at)) })}
      </p>}
      {task.state === "uncertain" && <p className={styles.report}>
        {t("structuredRail.task.uncertain")}
      </p>}
      {report && <p className={styles.report}>
        <span className={styles.label}>{t("structuredRail.task.latestReport")}</span>
        <span>{report}</span>
      </p>}
      <details className={styles.details}>
        <summary>{t("structuredRail.task.details")}</summary>
        <dl className={styles.facts}>
          {task.task_type && <><dt>{t("structuredRail.task.type")}</dt><dd>{task.task_type}</dd></>}
          {task.last_tool_name && <><dt>{t("structuredRail.task.lastTool")}</dt><dd>{task.last_tool_name}</dd></>}
          <dt>{t("structuredRail.task.id")}</dt><dd>{task.task_id}</dd>
          {first && <><dt>{t("structuredRail.task.firstObserved")}</dt><dd><time dateTime={first.iso}>{first.label}</time></dd></>}
          {last && <><dt>{t("structuredRail.task.lastReported")}</dt><dd><time dateTime={last.iso}>{last.label}</time></dd></>}
        </dl>
      </details>
    </article>
  );
}

/** The live worker's process scan can't be read (#1724): an unknown scan is never idle, so this
 *  session won't idle out. Said out loud, with the way to end it: Stop, which asks first and
 *  offers Stop everything for exactly this state. */
export function ScanUnknown({ onStop }: { onStop?: () => void }) {
  const t = useT();
  const brand = useBrand();
  return (
    <div className={styles.scanUnknown} role="status" data-testid="structured-scan-unknown">
      <span className={`${pane.led} ${pane.ledIdle}`} aria-hidden="true" />
      <span className={styles.scanUnknownText}>
        {t("structuredRail.notice.scanUnknown", { product: brand.name })}
      </span>
      {onStop && (
        <button type="button" className={styles.scanUnknownStop} onClick={onStop}>
          {t("structuredRail.notice.stop")}
        </button>
      )}
    </div>
  );
}

/** Jobs an interrupted exact Stop paused and could not resume (#1724): never left silently
 *  suspended. Said out loud, with Stop everything, which ends them. */
export function PausedUnresumed({ count, onStopEverything }: { count: number; onStopEverything?: () => void }) {
  const t = useT();
  return (
    <div className={styles.scanUnknown} role="alert" data-testid="structured-paused-unresumed">
      <span className={`${pane.led} ${pane.ledWarn}`} aria-hidden="true" />
      <span className={styles.scanUnknownText}>
        {t("structuredRail.notice.paused", { count, n: String(count) })}
      </span>
      {onStopEverything && (
        <button type="button" className={styles.scanUnknownStop} onClick={onStopEverything}>
          {t("structuredRail.notice.stopEverything")}
        </button>
      )}
    </div>
  );
}

/** Frames this worker couldn't read, outside any turn (#1725): those a turn carried are rows on that
 *  turn; this is the rest, and it is never silence. A fact, not a failure. */
export function FramesSkipped({ count }: { count: number }) {
  const t = useT();
  return (
    <div className={styles.scanUnknown} role="status" data-testid="structured-frames-skipped">
      <span className={`${pane.led} ${pane.ledIdle}`} aria-hidden="true" />
      <span className={styles.scanUnknownText}>
        {t("structuredRail.notice.framesSkipped", { count, n: String(count) })}
      </span>
    </div>
  );
}

/** Requests refused because their task id had already ended (#1725), with no turn to carry a row:
 *  never silence, and nothing for the operator to answer. */
export function RequestsRefused({ count }: { count: number }) {
  const t = useT();
  return (
    <div className={styles.scanUnknown} role="status" data-testid="structured-requests-refused">
      <span className={`${pane.led} ${pane.ledIdle}`} aria-hidden="true" />
      <span className={styles.scanUnknownText}>
        {t("structuredRail.notice.requestsRefused", { count, n: String(count) })}
      </span>
    </div>
  );
}

/** How long past its due time a wakeup still shows (#1927): the worker's own grace for the turn
 *  it starts. Past it, the wake didn't fire and the session idles out as before. */
export const WAKE_GRACE_SECONDS = 120;

/** The agent scheduled its own next check (#1927): the session stays up until then. A fact, not a
 *  job — nothing to stop or answer, so no control. */
export function WakeupPending({ at, reason }: { at: number; reason?: string }) {
  const t = useT();
  const time = new Date(at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return (
    <div className={styles.scanUnknown} role="status" data-testid="structured-wakeup">
      <span className={`${pane.led} ${pane.ledIdle}`} aria-hidden="true" />
      <span className={styles.scanUnknownText}>
        {reason ? t("structuredRail.notice.wakesReason", { time, reason }) : t("structuredRail.notice.wakes", { time })}
      </span>
    </div>
  );
}

/** A background task's request is waiting in the conversation (#1725). The card itself stays there,
 *  with what it asks and its decision; this is what says so while reading further up. */
export function BackgroundRequestsWaiting({ count }: { count: number }) {
  const t = useT();
  return (
    <div className={styles.scanUnknown} role="status" data-testid="structured-background-waiting">
      <span className={`${pane.led} ${pane.ledWarn}`} aria-hidden="true" />
      <span className={styles.scanUnknownText}>
        {t("structuredRail.notice.requestsWaiting", { count, n: String(count) })}
      </span>
    </div>
  );
}

/** A full conversation waiting for what still runs (#1725): held, not ended. A state in grey with
 *  its word, the count as honest as the list, and the way out now. Nothing is lost. */
export function RolloverHeld({ sentence, onStopResume }: { sentence: string; onStopResume?: () => void }) {
  const t = useT();
  return (
    <section className={styles.held} role="status" aria-label={t("structuredRail.held.label")}
      data-testid="structured-rollover-held">
      <p className={styles.heldTag}>
        <span className={`${pane.led} ${pane.ledIdle}`} aria-hidden="true" />
        {t("structuredRail.held.tag")}
      </p>
      <p className={styles.heldSentence}>{sentence}</p>
      <p className={styles.heldNote}>
        {t("structuredRail.held.note")}
      </p>
      {onStopResume && (
        <button type="button" className={styles.scanUnknownStop} onClick={onStopResume}
          data-testid="structured-rollover-stop">
          {t("structuredRail.held.stopResume")}
        </button>
      )}
    </section>
  );
}
