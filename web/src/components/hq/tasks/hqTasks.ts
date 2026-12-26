/** HQ's tasks as the strip and the working mark show them (#2103): pure derivations over the
 *  server's list (`GET /api/hq/tasks`). Everything here is the server's stored first lines,
 *  titles, counts and times; no model text reaches it. */
import { formatNumber, siteLocale } from "../../../lib/i18n/format";
import { t } from "../../../lib/i18n/runtime";
import type { HqTask, HqTaskList } from "../../../types/api";
import { formatElapsed } from "../../ask/askProcess";
import { askStepLabel } from "../../ask/askStep";

export const EMPTY_TASKS: HqTaskList = {
  tasks: [],
  recent: [],
  counts: { running: 0, queued: 0, question: 0 },
};

export type TaskCounts = HqTaskList["counts"];

/** A count and its printed form, for a counts line's message (`2 running`). */
const counted = (n: number) => ({ count: n, n: String(n) });

/** `1 running · 2 queued`, `2 running · 1 question`; empty when nothing is active. */
export function countsLine(c: TaskCounts): string {
  return [
    c.running > 0 ? t("hqTasks.counts.running", counted(c.running)) : "",
    c.queued > 0 ? t("hqTasks.counts.queued", counted(c.queued)) : "",
    c.question > 0 ? t("hqTasks.counts.question", counted(c.question)) : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The working mark: hidden when nothing runs, queues or waits; else the number of tasks, and
 *  whether one is parked on a question. */
export function workingMark(c: TaskCounts): { count: number; question: boolean; label: string } | null {
  const count = c.running + c.queued + c.question;
  if (count === 0) return null;
  const words = [
    c.running > 0 ? t("hqTasks.counts.running", counted(c.running)) : "",
    c.queued > 0 ? t("hqTasks.counts.queued", counted(c.queued)) : "",
    c.question > 0 ? t("hqTasks.mark.question", counted(c.question)) : "",
  ].filter(Boolean);
  return {
    count,
    question: c.question > 0,
    label: t("hqTasks.mark.label", { tasks: words.join(", ") }),
  };
}

/** The open tasks minus one conversation's (the HQ sidebar's own, #2103 follow-up): that
 *  conversation already shows its running turn, its queue and its question inline, with Stop
 *  and Withdraw, so the strip above it lists only the OTHER conversations'. `counts` are
 *  recounted over what is left; `hidesStoppable` says Stop all would also reach a task this
 *  view does not list. */
export function otherConversations(
  list: Pick<HqTaskList, "tasks" | "counts">,
  cid: string | null | undefined,
): { tasks: HqTask[]; counts: TaskCounts; hidesStoppable: boolean } {
  if (!cid) return { tasks: list.tasks, counts: list.counts, hidesStoppable: false };
  const tasks = list.tasks.filter((t) => t.cid !== cid);
  const counts: TaskCounts = { running: 0, queued: 0, question: 0 };
  for (const t of tasks)
    if (t.state === "running" || t.state === "queued" || t.state === "question")
      counts[t.state] += 1;
  const hidesStoppable = list.tasks.some(
    (t) => t.cid === cid && (t.state === "running" || t.state === "queued"),
  );
  return { tasks, counts, hidesStoppable };
}

/** Stop all is offered only when more than one task could be stopped or withdrawn. */
export function canStopAll(c: TaskCounts): boolean {
  return c.running + c.queued > 1;
}

/** `4 m`, `31 m`, `2 h`, `now`: how long ago a task ended. */
export function taskAge(endedAt: number | null, nowMs: number): string {
  if (typeof endedAt !== "number") return "";
  const s = Math.max(0, Math.floor(nowMs / 1000 - endedAt));
  if (s < 60) return t("hqTasks.age.now");
  if (s < 3600) return t("hqTasks.age.minutes", { n: String(Math.floor(s / 60)) });
  if (s < 86400) return t("hqTasks.age.hours", { n: String(Math.floor(s / 3600)) });
  return t("hqTasks.age.days", { n: String(Math.floor(s / 86400)) });
}

export type TaskTone = "run" | "wait" | "ask" | "rec" | "bad" | "warn";

export interface TaskRowView {
  key: string;
  tone: TaskTone;
  /** The LED's state class (`hud-led`). */
  led: "" | "idle" | "att";
  /** The state line: the running step in words, `Queued`, `HQ has a question`, `Answered`… */
  state: string;
  /** Right of the state line: `7 steps · 42 s` while running, an age once settled. */
  tally: string;
  question: string;
  conversation: string;
  action: "stop" | "withdraw" | "answer" | "resend" | "open";
}

/** A settled task's state line, read when the row is built. */
function recentWords(state: string): string {
  switch (state) {
    case "answered":
      return t("hqTasks.state.answered");
    case "question":
      return t("hqTasks.state.question");
    case "stopped":
      return t("hqTasks.state.stopped");
    case "failed":
      return t("hqTasks.state.failed");
    case "withdrawn":
      return t("hqTasks.state.withdrawn");
    case "not_started":
      return t("hqTasks.state.notStarted");
    default:
      return t("hqTasks.state.ended");
  }
}

/** What a task's question line shows: its stored first line; the server's own continuation
 *  after a card has no question of the Commander's. */
export function taskQuestion(task: HqTask): string {
  if (task.create_card) return t("hqTasks.question.createCard");
  if (task.via === "card") return t("hqTasks.question.afterConfirm");
  return task.question || t("hqTasks.question.noText");
}

/** One row of the strip. `elapsedMs` is the running turn's time NOW (the caller ticks it). */
export function taskRow(task: HqTask, nowMs: number, elapsedMs: number | null): TaskRowView {
  const base = {
    key: `${task.cid}:${task.turn_id}`,
    question: taskQuestion(task),
    conversation: task.conversation || t("hqTasks.row.untitled"),
  };
  if (task.state === "running") {
    const steps = t("hqTasks.row.steps", { count: task.steps, n: formatNumber(task.steps, undefined, siteLocale("US")) });
    return {
      ...base,
      tone: "run",
      led: "",
      state: task.stopping
        ? t("hqTasks.row.stopping")
        : askStepLabel(task.step ? { step: "tool", tool: task.step } : null),
      tally: elapsedMs === null ? steps : `${steps} · ${formatElapsed(elapsedMs)}`,
      action: "stop",
    };
  }
  if (task.state === "queued")
    return { ...base, tone: "wait", led: "idle", state: t("hqTasks.row.queued"), tally: "", action: "withdraw" };
  if (task.state === "question")
    return {
      ...base,
      tone: "ask",
      led: "att",
      state: t("hqTasks.state.question"),
      tally: taskAge(task.ended_at, nowMs),
      action: "answer",
    };
  const tone: TaskTone =
    task.state === "failed" ? "bad" : task.state === "not_started" ? "warn" : "rec";
  return {
    ...base,
    tone,
    led: "idle",
    state: recentWords(task.state),
    tally: task.state === "not_started" ? "" : taskAge(task.ended_at, nowMs),
    action: task.state === "not_started" ? "resend" : "open",
  };
}

/** The running turn's time at `nowMs`: the server's figure plus what passed on this page since
 *  the list was read (`readAtMs`). */
export function runningElapsed(t: HqTask, readAtMs: number, nowMs: number): number | null {
  if (typeof t.elapsed_ms !== "number") return null;
  return t.elapsed_ms + Math.max(0, nowMs - readAtMs);
}

/** How often the list is read: closely while anything runs or waits, slowly otherwise. */
export const TASKS_POLL_ACTIVE_MS = 4_000;
export const TASKS_POLL_IDLE_MS = 30_000;

export function tasksPollMs(c: TaskCounts): number {
  return c.running + c.queued > 0 ? TASKS_POLL_ACTIVE_MS : TASKS_POLL_IDLE_MS;
}
