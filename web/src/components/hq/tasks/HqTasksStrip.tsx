/** HQ's tasks strip (#2103): ONE component in three hosts — the head of HQ's conversation list
 *  (`page`), the head of the HQ sidebar (`sidebar`), and the shell's popover or sheet opened by
 *  the working mark (`topbar`).
 *
 *  A row is uniform, three lines: the state with its tally or age on the right, the question's
 *  first line, the conversation's name; each one line, ellipsised; the action on the right. A
 *  running task carries the #2076 process summary and **Stop**; a queued one **Withdraw**; one
 *  parked on a question links to its conversation with **Answer** (it has nothing to stop). The
 *  recent ones are links with a visible **Open**; one the server never started offers
 *  **Re-send**. **Stop all** shows only when more than one task could be stopped.
 *
 *  The sidebar passes its open conversation (`exceptCid`): that conversation shows its own
 *  running turn, queue and question inline, so the strip lists only the others' (one task, one
 *  place). Stop all is withheld there while it would also stop a task the strip hides.
 *
 *  Everything shown is the server's stored first lines, titles, counts and times (`hqTasks.ts`).
 */
import { ArrowRight, X } from "lucide-react";
import { useEffect, useState, type Ref } from "react";
import { Link } from "react-router-dom";

import { api } from "../../../lib/api";
import { keep, said, type Said } from "../../../lib/i18n/said";
import { useT } from "../../../lib/i18n/useT";
import { HQ_PATH, hqConversationPath } from "../../../lib/routes";
import type { HqTask } from "../../../types/api";
import { canStopAll, countsLine, otherConversations, runningElapsed, taskRow } from "./hqTasks";
import { announceHqTasks, stopAllHqTasks, useHqTasks } from "./hqTasksStore";
import s from "./HqTasks.module.css";

export type HqTasksHost = "page" | "sidebar" | "topbar";

/** How many settled tasks each host lists: the shell shows the server's whole window, HQ's own
 *  list a few, and the sidebar none (its room is the conversation's). */
const RECENT_SHOWN: Record<HqTasksHost, number> = { page: 3, sidebar: 0, topbar: 6 };

/** This page's clock, once a second, only while a task is running. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [ticking]);
  return now;
}

/** A failure in the strip's own words, kept (`said.ts`) so it reads in the language active when
 *  it is shown. */
class SaidError extends Error {
  readonly said: Said;
  constructor(said: Said) {
    super(typeof said === "string" ? said : said.id);
    this.said = said;
  }
}

/** What a failed action shows: the strip's own words, or the server's text as it came. */
function failure(e: unknown): Said {
  if (e instanceof SaidError) return e.said;
  return e instanceof Error && e.message ? e.message : keep("hqTasks.strip.failed");
}

/** Ask a question again that the server never started: the turn's own stored question, as a
 *  new turn in its conversation. */
async function resend(task: HqTask): Promise<void> {
  const c = await api.askConversation(task.cid);
  const turn = (c.turns ?? []).find((t) => t.turn_id === task.turn_id);
  if (!turn || !turn.question) throw new SaidError(keep("hqTasks.strip.gone"));
  await api.askMessageStream(
    task.cid,
    { turnId: crypto.randomUUID(), text: turn.question, contact: turn.contact ?? "off" },
    () => {},
  );
}

export function HqTasksStrip({
  host,
  onNavigate,
  onClose,
  closeRef,
  exceptCid,
}: {
  host: HqTasksHost;
  /** The conversation open beside the strip: its tasks are shown there, not here. */
  exceptCid?: string | null;
  /** A row's link was followed (the shell closes its popover or sheet). */
  onNavigate?: () => void;
  /** The shell's sheet: a Close in the head, always in reach. */
  onClose?: () => void;
  closeRef?: Ref<HTMLButtonElement>;
}) {
  const t = useT();
  const { list, readAt, loaded } = useHqTasks();
  const shown = otherConversations(list, exceptCid);
  const running = shown.tasks.some((t) => t.state === "running");
  const now = useNow(running);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [stoppingAll, setStoppingAll] = useState(false);
  const [resent, setResent] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<Said | null>(null);

  const act = async (key: string, fn: () => Promise<unknown>, after?: () => void) => {
    setBusy((b) => new Set(b).add(key));
    setFailed(null);
    try {
      await fn();
      after?.();
    } catch (e) {
      setFailed(failure(e));
    } finally {
      setBusy((b) => {
        const n = new Set(b);
        n.delete(key);
        return n;
      });
      announceHqTasks();
    }
  };

  const stopAll = async () => {
    setStoppingAll(true);
    setFailed(null);
    try {
      await stopAllHqTasks();
    } catch (e) {
      setFailed(failure(e));
    } finally {
      setStoppingAll(false);
    }
  };

  const recent = list.recent
    .filter((t) => !resent.has(`${t.cid}:${t.turn_id}`))
    .slice(0, RECENT_SHOWN[host]);
  // The sidebar shows the strip only while there is something to act on: its room is the
  // conversation's.
  if (host === "sidebar" && shown.tasks.length === 0) return null;
  const counts = countsLine(shown.counts);

  return (
    <section
      className={`${s.strip} ${s[host]}`}
      aria-label={t("hqTasks.name")}
      data-testid="hq-tasks"
      data-host={host}
    >
      <div className={s.head}>
        <h2 className={s.name}>{t("hqTasks.strip.title")}</h2>
        <span className={s.counts} data-testid="hq-tasks-counts">
          {counts}
        </span>
        {canStopAll(shown.counts) && !shown.hidesStoppable ? (
          <button
            type="button"
            className={s.stopAll}
            disabled={stoppingAll}
            onClick={() => void stopAll()}
            data-testid="hq-tasks-stop-all"
          >
            <span className={s.square} aria-hidden="true" />
            {t("hqTasks.strip.stopAll")}
          </button>
        ) : null}
        {onClose ? (
          <button
            ref={closeRef}
            type="button"
            className={s.close}
            onClick={onClose}
            aria-label={t("hqTasks.strip.close")}
            data-testid="hq-tasks-close"
          >
            <X size={20} aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {failed ? (
        <p className={s.failed} role="alert" data-testid="hq-tasks-error">
          {said(t, failed)}
        </p>
      ) : null}
      {shown.tasks.length === 0 ? (
        <p className={s.empty} data-testid="hq-tasks-empty">
          <span className="hud-led idle" aria-hidden="true" />
          {loaded ? t("hqTasks.strip.empty") : t("hqTasks.strip.reading")}
        </p>
      ) : (
        <ul className={s.rows} data-testid="hq-tasks-rows">
          {shown.tasks.map((task) => {
            const row = taskRow(task, now, runningElapsed(task, readAt, now));
            const waiting = busy.has(row.key);
            return (
              <li
                key={row.key}
                className={`${s.row} ${s[row.tone]}`}
                data-testid="hq-task"
                data-state={task.state}
              >
                {row.tone === "run" ? (
                  <div className={`nj-acquire ${s.bar}`} aria-hidden="true" />
                ) : null}
                <span className={`hud-led ${row.led}`} aria-hidden="true" />
                <div className={s.state}>
                  <span className={s.now}>{row.state}</span>
                  {row.tally ? <span className={s.tally}>{row.tally}</span> : null}
                </div>
                <div className={s.question}>{row.question}</div>
                <div className={s.conv}>{row.conversation}</div>
                <div className={s.action}>
                  {row.action === "stop" ? (
                    <button
                      type="button"
                      className={s.stop}
                      disabled={waiting || task.stopping}
                      onClick={() => void act(row.key, () => api.askStopTurn(task.cid, task.turn_id))}
                      aria-label={t("hqTasks.strip.stopLabel", { question: row.question })}
                      data-testid="hq-task-stop"
                    >
                      <span className={s.square} aria-hidden="true" />
                      {t("hqTasks.strip.stop")}
                    </button>
                  ) : row.action === "withdraw" ? (
                    <button
                      type="button"
                      className={s.withdraw}
                      disabled={waiting}
                      onClick={() =>
                        void act(row.key, () => api.askWithdrawTurn(task.cid, task.turn_id))
                      }
                      aria-label={t("hqTasks.strip.withdrawLabel", { question: row.question })}
                      data-testid="hq-task-withdraw"
                    >
                      {t("hqTasks.strip.withdraw")}
                    </button>
                  ) : (
                    <Link
                      className={s.open}
                      to={hqConversationPath(task.cid)}
                      onClick={onNavigate}
                      aria-label={t("hqTasks.strip.answerLabel", { conversation: row.conversation })}
                      data-testid="hq-task-answer"
                    >
                      {t("hqTasks.strip.answer")}
                      <ArrowRight size={14} aria-hidden="true" />
                    </Link>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {recent.length > 0 ? (
        <>
          <h3 className={s.sub}>{t("hqTasks.strip.recent")}</h3>
          <ul className={s.rows} data-testid="hq-tasks-recent">
            {recent.map((task) => {
              const row = taskRow(task, now, null);
              return (
                <li
                  key={row.key}
                  className={`${s.row} ${s.rec} ${s[row.tone]}`}
                  data-testid="hq-task-recent"
                  data-state={task.state}
                >
                  <span className="hud-led idle" aria-hidden="true" />
                  <div className={s.state}>
                    <span className={s.now}>{row.state}</span>
                    {row.tally ? <span className={s.tally}>{row.tally}</span> : null}
                  </div>
                  <div className={s.question}>{row.question}</div>
                  <div className={s.conv}>{row.conversation}</div>
                  <div className={s.action}>
                    {row.action === "resend" ? (
                      <button
                        type="button"
                        className={s.withdraw}
                        disabled={busy.has(row.key)}
                        onClick={() =>
                          void act(
                            row.key,
                            () => resend(task),
                            () => setResent((r) => new Set(r).add(row.key)),
                          )
                        }
                        aria-label={t("hqTasks.strip.resendLabel", { question: row.question })}
                        data-testid="hq-task-resend"
                      >
                        {t("hqTasks.strip.resend")}
                      </button>
                    ) : (
                      <Link
                        className={s.open}
                        to={hqConversationPath(task.cid)}
                        onClick={onNavigate}
                        aria-label={t("hqTasks.strip.openLabel", { conversation: row.conversation, state: row.state })}
                        data-testid="hq-task-open"
                      >
                        {t("hqTasks.strip.open")}
                        <ArrowRight size={14} aria-hidden="true" />
                      </Link>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      ) : null}
      {host === "topbar" ? (
        <div className={s.foot}>
          <Link to={HQ_PATH} onClick={onNavigate} data-testid="hq-tasks-open-hq">
            {t("hqTasks.strip.openHq")}
            <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
      ) : null}
    </section>
  );
}
