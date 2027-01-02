/** What starts a playbook, and one Save of the canvas (#3033, `flow_changes.py`). */
import type { AutomationConfig, AutomationState, Trigger } from "./automations";

/** One automation that runs this playbook, as the canvas draws it. */
export interface FlowStart {
  id: string;
  name: string;
  flow_id: string;
  project_id: string;
  revision: number;
  enabled: boolean;
  state: AutomationState;
  reapproval_reason: string;
  trigger: Trigger;
}
/** A project the playbook is applied to. Not `ready`: it has another version of it. */
export interface StartProject {
  id: string;
  name: string;
  ready: boolean;
  reason: string | null;
}
export interface FlowStarts {
  starts: FlowStart[];
  projects: StartProject[];
  /** Automations whose settings can't be read: any of them may start this playbook. */
  unreadable: number;
}

export type AutomationChange =
  | { op: "create"; key: string; config: AutomationConfig }
  | { op: "change"; id: string; revision: number; config: AutomationConfig }
  | { op: "remove"; id: string; revision: number };
export interface CanvasDraft {
  playbook: { id: string; revision: string; files: Record<string, unknown> } | null;
  automations: AutomationChange[];
}
export type ConsentAnswer = "keep" | "off";
export interface SaveRequest extends CanvasDraft {
  digest: string;
  operation_id: string;
  answers: Record<string, ConsentAnswer>;
}

export interface ChangeItem {
  kind: "playbook" | "automation";
  op: "create" | "change" | "remove";
  ref: string;
  id: string | null;
  name: string;
  /** `saved` to `not_tried` are a save's. */
  state: "open" | "saved" | "changed" | "refused" | "failed" | "not_tried";
  why: string;
  enabled: boolean;
  widened: string[];
  /** It is on and would be allowed more: the save needs `answers[ref]`. */
  ask: boolean;
  /** Saved switched off, because the same save holds it. */
  forced_off: boolean;
  lines?: string[];
  added?: string[];
  removed?: string[];
  renamed_from?: string;
  flows?: {
    id: string;
    title: string;
    op: "create" | "change" | "remove";
    added: string[];
    changed: string[];
    removed: string[];
  }[];
  other?: boolean;
  /** The playbook goes to this newer format, which an older BattleLab can't open. */
  newer_format?: number;
  destination_secret?: string;
  durable?: boolean;
}
export interface HeldStart {
  id: string;
  name: string;
  project_id: string;
}
interface Seen {
  items: ChangeItem[];
  /** Starts that are on and wait until their project has the new version. */
  held: HeldStart[];
  projects: StartProject[];
}
export interface ChangesReview extends Seen {
  digest: string;
}
export interface ChangesResult extends Seen {
  saved: boolean;
}
