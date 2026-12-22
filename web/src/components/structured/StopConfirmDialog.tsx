/** Stop, when background work is running (#1724): the app's one confirm dialog, listing what Stop
 *  ends as two kinds of observation — the agent's own tasks and the processes it started — never
 *  merged into one job count. Processes show only their program name and pid: their command
 *  lines can hold secrets and never leave the worker. Keep running comes first and holds focus.
 *
 *  Two kinds of confirmation (operator decision on PR #1757), never a heuristic:
 *  - **Exact** ("Stop and end jobs"): only for a COMPLETE list (every process and task named, a
 *    readable scan). The worker rechecks it against a fresh scan; any change comes back here
 *    ("changed since you opened this", new rows stamped NEW) and needs a new confirmation.
 *  - **Stop everything**: explicitly disclosed as ending everything the agent started in this
 *    session, listed or not, and bound to this worker generation. Offered beside the exact one
 *    on a refreshed list (so a looping job is one more tap, never an endless refresh), and as the
 *    ONLY confirm when the list exceeds what the dialog can show, the process scan can't be read,
 *    or the worker can't be reached. */
import { useEffect, useState } from "react";
import { useBrand } from "../../app/brand";
import { humanDuration } from "../../lib/format";
import { rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import type { StructuredStopInventory } from "../../types/api";
import { ConfirmDialog } from "../templates/ConfirmDialog";
import pane from "./StructuredPane.module.css";
import styles from "./BackgroundWork.module.css";

const identity = (p: { pid: number; start: number }) => `${p.pid}:${p.start}`;

function since(epoch: number | null | undefined, now: number): string | null {
  return typeof epoch === "number" && Number.isFinite(epoch) && epoch > 0
    ? humanDuration(Math.max(0, now - epoch))
    : null;
}

export function StopConfirmDialog({
  inventory,
  previous,
  busy,
  onKeep,
  onStop,
  returnFocusTo,
  resuming = false,
}: {
  inventory: StructuredStopInventory;
  /** The list the operator was looking at when the server refused (409): this one changed. */
  previous: StructuredStopInventory | null;
  busy: boolean;
  onKeep: () => void;
  /** `everything`: the Stop everything confirmation, else the exact one. */
  onStop: (everything: boolean) => void;
  returnFocusTo?: HTMLElement | null;
  /** Stop and resume (#1725): the same confirmation, under what it is for. */
  resuming?: boolean;
}) {
  const t = useT();
  const brand = useBrand();
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now() / 1000), 10_000);
    return () => clearInterval(timer);
  }, []);
  const unreachable = inventory.reach === "unreachable";
  const unknown = unreachable || inventory.scan === "unknown";
  const moreTasks = inventory.engine_more ?? 0;
  // Past what the dialog can show, or past what is tracked at all (#1725): never confirmed exactly.
  const over = inventory.more > 0 || moreTasks > 0 || !!inventory.overflow;
  // The exact confirmation needs a list the dialog can show in full.
  const exact = !unknown && !over && inventory.digest !== null;
  const seen = new Set((previous?.processes ?? []).map(identity));
  const seenTasks = new Set((previous?.tasks ?? []).map((t) => t.task_id));
  const processCount = inventory.processes.length + inventory.more;
  const taskCount = inventory.tasks.length + moreTasks;
  const jobs = taskCount + processCount;
  return (
    <ConfirmDialog
      tag={t("structuredRail.stop.tag")}
      title={resuming ? t("structuredRail.stop.titleResume") : t("structuredRail.stop.title")}
      cancelLabel={t("structuredRail.stop.keep")}
      confirmLabel={
        busy
          ? t("structuredRail.stop.stopping")
          : exact
            ? t("structuredRail.stop.exact")
            : t("structuredRail.stop.everything")
      }
      danger
      safeFirst
      busy={busy}
      onCancel={onKeep}
      onConfirm={() => onStop(!exact)}
      secondary={
        exact && previous
          ? {
              label: t("structuredRail.stop.everything"),
              onClick: () => onStop(true),
              markers: { "data-testid": "structured-stop-everything" },
            }
          : undefined
      }
      returnFocusTo={returnFocusTo}
      markers={{
        dialog: {
          "data-testid": "structured-stop-confirm",
          "data-scan": inventory.scan,
          "data-kind": exact ? "exact" : "everything",
          ...(unreachable ? { "data-reach": "unreachable" } : {}),
        },
        confirm: { "data-testid": "structured-stop-confirm-go" },
      }}
    >
      {previous && (
        <p className={`${styles.notice} ${styles.noticeChanged}`} role="status"
          data-testid="structured-stop-changed">
          <span className={`${pane.led} ${pane.ledWarn}`} aria-hidden="true" />
          {t("structuredRail.stop.changed")}
        </p>
      )}
      {unreachable ? (
        <p className={styles.notice} role="status" data-testid="structured-stop-unreachable">
          <span className={`${pane.led} ${pane.ledIdle}`} aria-hidden="true" />
          {t("structuredRail.stop.unreachable", { product: brand.name })}
        </p>
      ) : unknown ? (
        <p className={styles.notice} role="status" data-testid="structured-stop-unknown">
          <span className={`${pane.led} ${pane.ledIdle}`} aria-hidden="true" />
          {t("structuredRail.stop.unknown", { product: brand.name })}
        </p>
      ) : over ? (
        <p className={styles.notice} role="status" data-testid="structured-stop-over">
          <span className={`${pane.led} ${pane.ledIdle}`} aria-hidden="true" />
          {t("structuredRail.stop.over")}
        </p>
      ) : null}
      <p className={styles.stopLead}>
        {exact
          ? t("structuredRail.stop.leadExact", { count: jobs, n: String(jobs) })
          : t("structuredRail.stop.leadRunning", {
              processes: unknown
                ? t("structuredRail.stop.processesUnknown")
                : t("structuredRail.stop.processCount", { count: processCount, n: String(processCount) }),
              tasks: t("structuredRail.stop.taskCount", { count: taskCount, n: String(taskCount) }),
            })}
      </p>
      {(inventory.tasks.length > 0 || moreTasks > 0) && (
        <section aria-label={t("structuredRail.stop.tasks")}>
          <h3 className={styles.stopGroup}>{t("structuredRail.stop.tasksHead", { n: String(taskCount) })}</h3>
          <ul className={styles.stopList} data-testid="structured-stop-tasks">
            {inventory.tasks.map((task) => (
              <li key={task.task_id} data-new={previous && !seenTasks.has(task.task_id) ? "" : undefined}>
                <span className={`${pane.led} ${pane.ledUp}`} aria-hidden="true" />
                <span className={styles.stopName}>
                  {task.description || task.task_type || task.task_id}
                  {previous && !seenTasks.has(task.task_id) && <span className={styles.stamp}>{t("structuredRail.stop.new")}</span>}
                </span>
                <span className={styles.stopMeta}>
                  {since(task.started_at, now)
                    ? t("structuredRail.stop.taskRunning", { since: since(task.started_at, now) })
                    : t("structuredRail.stop.task")}
                </span>
              </li>
            ))}
            {moreTasks > 0 && (
              <li data-testid="structured-stop-more-tasks">
                <span className={styles.stopName}>
                  {t("structuredRail.stop.moreTasks", { count: moreTasks, n: String(moreTasks) })}
                </span>
              </li>
            )}
          </ul>
        </section>
      )}
      <section aria-label={t("structuredRail.stop.processes")}>
        <h3 className={styles.stopGroup}>
          {unknown
            ? t("structuredRail.stop.processesHeadUnknown")
            : t("structuredRail.stop.processesHead", { n: String(processCount) })}
        </h3>
        {unknown ? (
          <ul className={styles.stopList} data-testid="structured-stop-processes">
            <li>
              <span className={styles.unknownMark} aria-hidden="true" />
              <span className={styles.stopName}>{t("structuredRail.stop.cantList")}</span>
              <span className={styles.stopMeta}>
                {unreachable ? t("structuredRail.stop.workerSilent") : t("structuredRail.stop.scanSilent")}
              </span>
            </li>
          </ul>
        ) : processCount > 0 ? (
          <ul className={styles.stopList} data-testid="structured-stop-processes">
            {inventory.processes.map((p) => (
              <li key={identity(p)} data-new={previous && !seen.has(identity(p)) ? "" : undefined}>
                <span className={`${pane.led} ${pane.ledUp}`} aria-hidden="true" />
                <span className={styles.stopName}>
                  {t("structuredRail.process.title", { comm: p.comm, pid: String(p.pid) })}
                  {previous && !seen.has(identity(p)) && <span className={styles.stamp}>{t("structuredRail.stop.new")}</span>}
                </span>
                <span className={styles.stopMeta}>
                  {since(p.started_at, now)
                    ? t("structuredRail.stop.processStarted", { since: since(p.started_at, now) })
                    : t("structuredRail.stop.process")}
                </span>
              </li>
            ))}
            {inventory.more > 0 && (
              <li data-testid="structured-stop-more-processes">
                <span className={styles.stopName}>
                  {t("structuredRail.stop.moreProcesses", { count: inventory.more, n: String(inventory.more) })}
                </span>
              </li>
            )}
          </ul>
        ) : (
          <p className={styles.stopMeta}>{t("structuredRail.stop.noneRunning")}</p>
        )}
      </section>
      {inventory.overflow && (
        <p className={`${styles.notice} ${styles.noticeChanged}`} role="status"
          data-testid="structured-stop-untracked">
          <span className={`${pane.led} ${pane.ledWarn}`} aria-hidden="true" />
          {t("structuredRail.stop.untracked")}
        </p>
      )}
      {(!exact || previous) && (
        <p className={`${styles.notice} ${styles.noticeChanged}`}
          data-testid="structured-stop-everything-disclosure">
          {exact ? t("structuredRail.stop.disclosureEverything") : t("structuredRail.stop.disclosure")}
        </p>
      )}
      {exact && (
        <p className={styles.stopNote} data-testid="structured-stop-also-ends">
          {t("structuredRail.stop.alsoEnds")}
        </p>
      )}
      <p className={styles.stopNote}>
        {rich(t("structuredRail.stop.kept"), [(x) => <b>{x}</b>])}
      </p>
    </ConfirmDialog>
  );
}
