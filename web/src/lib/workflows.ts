/** Workflows (#2604): the pure half of the Workflows page. Every word is built from the server's
 *  public view. A schedule answer is one of three plain strings the server reads:
 *  `hourly`, `daily HH:MM` or `weekly <day> HH:MM`. */
import type { Tone } from "./automations";
import { cadenceWords, whenWords } from "./automations";
import { formatNumber } from "./i18n/format";
import type {
  Workflow,
  WorkflowAnswers,
  WorkflowBlock,
  WorkflowBlockKind,
  WorkflowDefinition,
  WorkflowQuestion,
  WorkflowStatus,
} from "../types/workflows";

export const DAYS = [
  ["mon", "Monday"],
  ["tue", "Tuesday"],
  ["wed", "Wednesday"],
  ["thu", "Thursday"],
  ["fri", "Friday"],
  ["sat", "Saturday"],
  ["sun", "Sunday"],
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

const STATUS: Record<WorkflowStatus, { word: string; tone: Tone }> = {
  on: { word: "On", tone: "up" },
  off: { word: "Off", tone: "idle" },
  paused: { word: "Paused", tone: "degraded" },
  failing: { word: "Failing", tone: "down" },
  changed: { word: "Changed elsewhere", tone: "degraded" },
  needs_confirm: { word: "Needs your confirmation", tone: "degraded" },
  missing: { word: "Automation missing", tone: "down" },
  setup_unfinished: { word: "Setup not finished", tone: "degraded" },
};

export function statusWord(status: string): { word: string; tone: Tone } {
  return STATUS[status as WorkflowStatus] ?? { word: status || "Unknown", tone: "idle" };
}

/** "Every day at 08:00 · last run 10:42 today · next 08:00 tomorrow". */
export function scheduleLine(w: Workflow, nowS: number): string {
  const parts: string[] = [];
  const t = w.trigger;
  if (t && t.kind === "schedule" && t.cadence) parts.push(cadenceWords(t.cadence));
  if (w.latest) parts.push(`last run ${whenWords(w.latest.at, nowS)}`);
  else if (w.first_run === "started") parts.push("first run started");
  if (w.next_run_at != null) parts.push(`next ${whenWords(w.next_run_at, nowS)}`);
  return parts.join(" · ");
}

/** The result line of a row: what the last run produced, or what it is waiting on. */
export function resultLine(w: Workflow): string {
  if (w.state !== "ready") return w.error || "Setup stopped before it finished.";
  if (w.drift?.confirm) return "New runs are paused until you confirm what it does now.";
  if (w.drift) return w.drift.detail;
  const l = w.latest;
  if (!l) {
    if (w.first_run === "uncertain")
      return "The first run may have started. It was not started a second time.";
    return w.status === "on" ? "No run yet." : "";
  }
  const state = runState(w);
  if (state === "asked") return "A run asked to use a tool and waits for your answer.";
  if (state === "running") return "A run is in progress.";
  if (state === "refused")
    return `A tool request got no answer for ${l.request_wait_minutes ?? 10} minutes and was refused, so the last run ended without a result.`;
  if (state === "stopped") return `The last run was ${l.stopped}, before it finished.`;
  if (state === "failed")
    return l.agent_error
      ? `The last run made no report: its agent stopped with an error. It said: “${l.agent_error}”`
      : "The last run made no report: its agent stopped with an error.";
  if (l.result) return l.result.text;
  if (l.result_class === "failed") return `The last run failed: ${l.reason || "no reason given"}`;
  if (l.result_class === "skipped") return `The last run was skipped: ${l.reason || "no reason given"}`;
  return "The last run finished without a report.";
}

/** The longest sentence "Something else" hands to HQ (#2731). */
export const SOMETHING_ELSE_MAX = 400;

/** What "Something else" sends HQ (#2731): the operator's sentence, said to be a workflow request
 *  so HQ reads the gallery first. One line; the sentence is the operator's own words. */
export function somethingElse(sentence: string): string {
  return `Set up a workflow for me: ${sentence.replace(/\s+/g, " ").trim().slice(0, SOMETHING_ELSE_MAX)}`;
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

export const BLOCK_WORDS: Record<WorkflowBlockKind, string> = {
  automation: "Automation",
  template: "Prompt template",
  specialist: "Specialist",
  skill: "Skill",
  playbook: "Playbook",
  project: "Project",
  folder: "Folder",
};

/** Where a block lives after setup, in the words of the navigation. */
export const BLOCK_PLACE: Record<WorkflowBlockKind, string> = {
  automation: "Workflows → Automations",
  template: "Library → Prompt Templates",
  specialist: "Library → Specialists",
  skill: "Library → Skills",
  playbook: "Library → Playbooks",
  project: "Projects",
  folder: "your folder",
};

// Counts are said as "<what>: <n>", so no English plural is made by hand (lib/i18n/literals.ts).
export function setsUpWords(blocks: WorkflowBlock[], installsNothing = false): string {
  // A mission item creates only its automation: the rest it names is the operator's already.
  const what = installsNothing ? "Blocks it is made of" : "Blocks it sets up";
  return `${what}: ${formatNumber(blocks.length)}`;
}

/** "Automations set up from it: 2", "Not set up yet", or nothing when the count could not be
 *  read. */
export function inUseWords(n: number | undefined): string {
  if (n === undefined) return "";
  if (n === 0) return "Not set up yet";
  return `Automations set up from it: ${formatNumber(n)}`;
}
