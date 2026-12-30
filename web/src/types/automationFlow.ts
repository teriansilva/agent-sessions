/** `GET /api/automations/{id}/flow` (#2981 P1a): one automation as a flow. */
import type { AutomationBlock, AutomationState, RunSummary, Trigger } from "./automations";
import type { MissionStep, MissionSteps } from "./missionSteps";

/** What starts it. A webhook start names no webhook here: `blocks` links it. */
export type FlowTrigger = Exclude<Trigger, { kind: "webhook" }> | { kind: "webhook" };

export interface FlowAction {
  kind: string;
  /** The actions gallery's id and name for it. */
  id: string | null;
  label: string | null;
  plugin?: string;
  engine?: string;
  session_key?: string;
  close_when_done?: boolean;
  /** "Run a playbook": who approves each run. */
  start?: "approval" | "unattended" | string;
}

/** A mission step as the board reads it, without what only the mission page can act on. */
export type FlowStep = Pick<
  MissionStep,
  | "id"
  | "title"
  | "actor"
  | "objective"
  | "after"
  | "derived"
  | "assignment"
  | "why_not"
  | "held"
  | "hold_text"
  | "refusal"
  | "rework"
  | "rework_edge"
  | "runs"
> & {
  /** The step whose rework sent the work back here for the newest run, by that run's record. */
  returned_by?: string | null;
};

/** One recorded event. `step` null: the automation's own run, and `event` is one of its steps. */
export interface FlowEvent {
  at: number;
  step: string | null;
  event: string;
  episode: number | null;
}

export interface AutomationFlow {
  automation: {
    id: string;
    name: string;
    revision: number;
    state: AutomationState;
    trigger: FlowTrigger | null;
    action: FlowAction | null;
    blocks: AutomationBlock[];
  };
  /** The picked run, or null for what a run would do now. */
  run: RunSummary | null;
  runs: RunSummary[];
  total_runs: number;
  source: "plan" | "run";
  steps: FlowStep[];
  objectives: NonNullable<MissionSteps["objectives"]>;
  mission: { id: string; title: string | null; state: string | null; revision: number | null } | null;
  /** Why the steps are missing or incomplete, in the server's words. */
  reason: string | null;
  /** What happened, oldest first; the newest 200. */
  history: FlowEvent[];
  history_omitted: number;
}
