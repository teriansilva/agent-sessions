/** Workflows (#2604): the pure half of the Workflows page. Every word is built from the server's
 *  public view. A schedule answer is one of three plain strings the server reads:
 *  `hourly`, `daily HH:MM` or `weekly <day> HH:MM`. */
import type { Tone } from "./automations";
import { cadenceWords, whenWords } from "./automations";
import { formatNumber } from "./i18n/format";
import { t } from "./i18n/runtime";
import type {
  Workflow,
  WorkflowAnswers,
  WorkflowBlock,
  WorkflowBlockKind,
  WorkflowDefinition,
  WorkflowQuestion,
  WorkflowStatus,
} from "../types/workflows";

/** The schedule's days: the id the server reads, and its name in the language active when shown. */
export const DAYS = [
  ["mon", () => t("workflows.day.mon")],
  ["tue", () => t("workflows.day.tue")],
  ["wed", () => t("workflows.day.wed")],
  ["thu", () => t("workflows.day.thu")],
  ["fri", () => t("workflows.day.fri")],
  ["sat", () => t("workflows.day.sat")],
  ["sun", () => t("workflows.day.sun")],
] as const;

export interface ScheduleParts {
  every: "hourly" | "daily" | "weekly";
  day: string;
  time: string;
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** A schedule answer as the three controls show it. Anything unreadable is "daily 08:00". */
export function parseSchedule(raw: string | undefined): ScheduleParts {
  const parts = (raw ?? "").trim().split(/\s+/);
  if (parts[0] === "hourly") return { every: "hourly", day: "mon", time: "08:00" };
  if (parts[0] === "weekly" && DAYS.some(([d]) => d === parts[1]) && TIME_RE.test(parts[2] ?? ""))
    return { every: "weekly", day: parts[1], time: parts[2] };
  if (parts[0] === "daily" && TIME_RE.test(parts[1] ?? ""))
    return { every: "daily", day: "mon", time: parts[1] };
  return { every: "daily", day: "mon", time: "08:00" };
}

export function formatSchedule(p: ScheduleParts): string {
  const time = TIME_RE.test(p.time) ? p.time : "08:00";
  if (p.every === "hourly") return "hourly";
  if (p.every === "weekly") return `weekly ${p.day} ${time}`;
  return `daily ${time}`;
}

/** The form's first values: each question's default, a list as its lines. */
export function initialAnswers(
  defn: Pick<WorkflowDefinition, "questions">,
  from?: WorkflowAnswers,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const q of defn.questions) {
    const have = from?.[q.name];
    if (Array.isArray(have)) out[q.name] = have.join("\n");
    else if (typeof have === "string") out[q.name] = have;
    else if (q.type === "schedule") out[q.name] = formatSchedule(parseSchedule(q.default));
    else out[q.name] = q.default ?? "";
  }
  return out;
}

/** What the form sends: empty optional answers are left out, lines are a list. */
export function answersBody(
  defn: Pick<WorkflowDefinition, "questions">,
  values: Record<string, string>,
): WorkflowAnswers {
  const out: WorkflowAnswers = {};
  for (const q of defn.questions) {
    const v = (values[q.name] ?? "").trim();
    if (!v) continue;
    out[q.name] =
      q.type === "lines"
        ? v
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
        : v;
  }
  return out;
}

/** The required questions still without an answer, by label. */
export function missingAnswers(
  defn: Pick<WorkflowDefinition, "questions">,
  values: Record<string, string>,
): WorkflowQuestion[] {
  return defn.questions.filter((q) => q.required && !(values[q.name] ?? "").trim());
}

/** A new install's id: made once per open form, so a second click is the same workflow. */
export function newRequestId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `wf-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const HELD_PREFIX = "bl-workflow-setup:";
const VALID_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** The install id of a setup form shown INSIDE another flow (#2624), kept for the tab under
 *  `scope` + definition. Such a form is unmounted by its host's own Back, by a detour to fix a
 *  missing thing and by leaving the flow; with a new id on every mount, an install whose answer
 *  was lost would be posted again as a second workflow. The same id is the same operation to the
 *  server, so the retry rejoins it. The id is no secret; storage that fails means a per-mount id. */
export function heldRequestId(scope: string, definitionId: string): string {
  const key = `${HELD_PREFIX}${scope}:${definitionId}`;
  try {
    const held = window.sessionStorage.getItem(key);
    if (held && VALID_ID.test(held)) return held;
    const made = newRequestId();
    window.sessionStorage.setItem(key, made);
    return made;
  } catch {
    return newRequestId();
  }
}

/** The install answered: the next setup of this workflow in this place is a new operation. */
export function forgetRequestId(scope: string, definitionId: string): void {
  try {
    window.sessionStorage.removeItem(`${HELD_PREFIX}${scope}:${definitionId}`);
  } catch {
    /* nothing was held */
  }
}

const STATUS: Record<WorkflowStatus, { word: () => string; tone: Tone }> = {
  on: { word: () => t("workflows.status.on"), tone: "up" },
  off: { word: () => t("workflows.status.off"), tone: "idle" },
  paused: { word: () => t("workflows.status.paused"), tone: "degraded" },
  failing: { word: () => t("workflows.status.failing"), tone: "down" },
  changed: { word: () => t("workflows.status.changed"), tone: "degraded" },
  needs_confirm: { word: () => t("workflows.status.needsConfirm"), tone: "degraded" },
  missing: { word: () => t("workflows.status.missing"), tone: "down" },
  setup_unfinished: { word: () => t("workflows.status.setupUnfinished"), tone: "degraded" },
};

export function statusWord(status: string): { word: string; tone: Tone } {
  const known = STATUS[status as WorkflowStatus];
  if (known) return { word: known.word(), tone: known.tone };
  return { word: status || t("workflows.status.unknown"), tone: "idle" };
}

/** "Every day at 08:00 · last run 10:42 today · next 08:00 tomorrow". */
export function scheduleLine(w: Workflow, nowS: number): string {
  const parts: string[] = [];
  const tr = w.trigger;
  if (tr && tr.kind === "schedule" && tr.cadence) parts.push(cadenceWords(tr.cadence));
  if (w.latest) parts.push(t("workflows.schedule.lastRun", { when: whenWords(w.latest.at, nowS) }));
  else if (w.first_run === "started") parts.push(t("workflows.schedule.firstRunStarted"));
  if (w.next_run_at != null) parts.push(t("workflows.schedule.next", { when: whenWords(w.next_run_at, nowS) }));
  return parts.join(" · ");
}

/** The result line of a row: what the last run produced, or what it is waiting on. */
export function resultLine(w: Workflow): string {
  if (w.state !== "ready") return w.error || t("workflows.result.setupStopped");
  if (w.drift?.confirm) return t("workflows.result.confirm");
  if (w.drift) return w.drift.detail;
  const l = w.latest;
  if (!l) {
    if (w.first_run === "uncertain")
      return t("workflows.result.uncertain");
    return w.status === "on" ? t("workflows.result.noRun") : "";
  }
  const state = runState(w);
  if (state === "asked") return t("workflows.result.asked");
  if (state === "running") return t("workflows.result.running");
  if (state === "refused")
    return t("workflows.result.refused", { minutes: String(l.request_wait_minutes ?? 10) });
  if (state === "stopped") return t("workflows.result.stopped", { how: l.stopped });
  if (state === "failed")
    return l.agent_error
      ? t("workflows.result.agentErrorSaid", { error: l.agent_error })
      : t("workflows.result.agentError");
  if (l.result) return l.result.text;
  if (l.result_class === "failed")
    return t("workflows.result.failed", { reason: l.reason || t("workflows.result.noReason") });
  if (l.result_class === "skipped")
    return t("workflows.result.skipped", { reason: l.reason || t("workflows.result.noReason") });
  return t("workflows.result.noReport");
}

/** The longest sentence "Something else" hands to HQ (#2731). */
export const SOMETHING_ELSE_MAX = 400;

/** What "Something else" sends HQ (#2731): the operator's sentence, said to be a workflow request
 *  so HQ reads the gallery first. One line; the sentence is the operator's own words. */
export function somethingElse(sentence: string): string {
  return t("workflows.somethingElse", {
    sentence: sentence.replace(/\s+/g, " ").trim().slice(0, SOMETHING_ELSE_MAX),
  });
}

/** What the latest run is doing beyond its outcome. A run's outcome is "ok" from the moment its
 *  session was briefed, so only the server's `open` says it is still at work, and only its
 *  `request` says it waits on you or ended because nobody answered. */
export function runState(w: Workflow): "asked" | "running" | "refused" | "stopped" | "failed" | null {
  const l = w.latest;
  if (!l) return null;
  if (l.result_class === "pending") return "running";
  // A confirmed stop is final. Its session can still be listed as open until the close sweep
  // settles it, so it is checked first.
  if (l.stopped && !l.result) return "stopped";
  // So is a brief its agent failed on: nothing more comes of that run.
  if (typeof l.agent_error === "string" && !l.result) return "failed";
  if (l.open) return l.request === "asked" ? "asked" : "running";
  if (l.result) return null;
  return l.request === "refused" ? "refused" : null;
}

// ---- building blocks (#2653) ---------------------------------------------------------------------

/** A block's kind in words, in the language active when shown; an unknown kind as it came. */
export function blockWord(kind: string): string {
  switch (kind as WorkflowBlockKind) {
    case "automation":
      return t("workflows.block.automation");
    case "template":
      return t("workflows.block.template");
    case "specialist":
      return t("workflows.block.specialist");
    case "skill":
      return t("workflows.block.skill");
    case "playbook":
      return t("workflows.block.playbook");
    case "project":
      return t("workflows.block.project");
    case "folder":
      return t("workflows.block.folder");
    default:
      return kind;
  }
}

/** Where a block lives after setup, in the words of the navigation; "" for an unknown kind. */
export function blockPlace(kind: string): string {
  switch (kind as WorkflowBlockKind) {
    case "automation":
      return t("workflows.place.automation");
    case "template":
      return t("workflows.place.template");
    case "specialist":
      return t("workflows.place.specialist");
    case "skill":
      return t("workflows.place.skill");
    case "playbook":
      return t("workflows.place.playbook");
    case "project":
      return t("workflows.place.project");
    case "folder":
      return t("workflows.place.folder");
    default:
      return "";
  }
}

// Counts are said as "<what>: <n>", so no English plural is made by hand (lib/i18n/literals.ts).
export function setsUpWords(blocks: WorkflowBlock[], installsNothing = false): string {
  // A mission item creates only its automation: the rest it names is the operator's already.
  const n = formatNumber(blocks.length);
  return installsNothing ? t("workflows.blocks.madeOf", { n }) : t("workflows.blocks.setsUp", { n });
}

/** "Automations set up from it: 2", "Not set up yet", or nothing when the count could not be
 *  read. */
export function inUseWords(n: number | undefined): string {
  if (n === undefined) return "";
  if (n === 0) return t("workflows.inUse.none");
  return t("workflows.inUse.count", { n: formatNumber(n) });
}
