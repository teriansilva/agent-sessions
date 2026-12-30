/** What the running board and the flow above it both say about a step (#1581, #2795): one source,
 *  so a node and its row can never show different words. Every word is the server's. */
import { t } from "../../lib/i18n/runtime";
import type { MissionStep } from "../../types/missionSteps";
import type { LedTone } from "../hud/Meters";

/** What the words need: the board's step, or the part of it an automation's flow reads (#2981). */
export type StepFacts = Pick<
  MissionStep,
  "actor" | "after" | "derived" | "hold_text" | "refusal" | "runs" | "why_not"
>;
export type StepState = { word: string; tone: "live" | "warn" | "" };

export const OPEN = new Set(["claimed", "running", "unknown"]);

export function shortKey(key: string): string {
  const [engine, id = ""] = key.split(":");
  return id.length > 12 ? `${engine}:${id.slice(0, 4)}…${id.slice(-4)}` : key;
}

export function stateOf(step: StepFacts): StepState {
  const last = step.runs[step.runs.length - 1];
  if (last && OPEN.has(last.state)) {
    return {
      word: last.state,
      tone: last.state === "unknown" ? "warn" : "live",
    };
  }
  // A launch the plan approval refused before anything was claimed (#1951 slice B).
  if (step.refusal && step.derived !== "done")
    return { word: "refused", tone: "warn" };
  if (last && (last.state === "refused" || last.state === "failed")) {
    if (step.derived !== "done") return { word: last.state, tone: "warn" };
  }
  if (step.derived === "done") return { word: "done", tone: "live" };
  if (step.hold_text) return { word: "held", tone: "" };
  if (step.derived === "failed") return { word: "failed", tone: "warn" };
  return { word: step.derived, tone: "" };
}

function capital(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/** Why an agent step is not running, as the row says it; null when there is nothing to say. */
export function whyText(step: StepFacts): string | null {
  const last = step.runs[step.runs.length - 1];
  if (
    step.actor !== "agent" ||
    !step.why_not ||
    (last && OPEN.has(last.state)) ||
    step.derived === "done"
  )
    return null;
  if (step.why_not === "waiting for an earlier step" && step.after.length)
    return t("missions.stepState.waitsFor", { steps: step.after.join(t("missions.stepState.and")) });
  return step.why_not.startsWith("waiting") || step.derived !== "ready"
    ? capital(step.why_not)
    : t("missions.stepState.startLater", { why: capital(step.why_not) });
}

/** The state's LED, for a picture of the steps. */
export function ledTone(step: StepFacts, st: StepState): LedTone {
  if (st.tone === "warn") return st.word === "failed" ? "down" : "att";
  if (st.word === "done") return "up";
  if (st.tone === "live") return "draft";
  return step.hold_text ? "att" : "idle";
}

/** Why a step stands where it does, in the server's words (the row's own lines). */
export function reasonOf(step: StepFacts, st: StepState): string | null {
  if (step.refusal && step.derived !== "done") return step.refusal.text;
  if (step.hold_text) return step.hold_text;
  const last = step.runs[step.runs.length - 1];
  if (st.tone === "warn" && last?.detail) return last.detail;
  return whyText(step);
}
