/** Workflows (#2604), as `routes/workflows.py` serves them. A workflow is a bundled definition plus
 *  the operator's answers; the server turns it into a project and an automation. */
import type { Trigger } from "./automations";

export type QuestionType = "text" | "lines" | "choice" | "schedule";

export interface WorkflowQuestion {
  name: string;
  type: QuestionType;
  label: string;
  required: boolean;
  hint?: string;
  default?: string;
  choices?: string[];
}

export interface WorkflowLimits {
  max_runs_per_day: number;
  pause_after_failures: number;
  max_run_minutes: number;
}

/** What is missing before a definition can be set up, and which setting fixes it. */
export interface WorkflowNeed {
  code: string;
  title: string;
  detail: string;
  fix: "agents" | "project_roots" | string;
}

export interface WorkflowDefinition {
  id: string;
  title: string;
  summary: string;
  category: string;
  runs_as: string;
  first_run: boolean;
  questions: WorkflowQuestion[];
  limits: WorkflowLimits;
  needs?: WorkflowNeed[];
  /** The ordinary building blocks a setup of this item creates (#2653), for its card. */
  blocks?: WorkflowBlock[];
  /** Why the item is only what it is ("no specialist and no skill…"), when that needs saying. */
  note?: string;
  /** How many automations were set up from it. Absent when that could not be counted. */
  in_use?: number;
  /** A mission item (#2653): the deployed playbook its runs start. It installs nothing. */
  mission?: { playbook: string; flow: string; title: string };
}

export type WorkflowBlockKind =
  | "automation"
  | "template"
  | "specialist"
  | "skill"
  | "playbook"
  | "project"
  | "folder";

/** One building block, on a card (what the item is made of) or in a preview (what this setup
 *  creates or uses: then `new` says which). */
export interface WorkflowBlock {
  kind: WorkflowBlockKind;
  name: string;
  detail: string;
  id?: string;
  new?: boolean;
}

export interface WorkflowEngine {
  id: string;
  label: string;
}

export interface WorkflowDefinitions {
  definitions: WorkflowDefinition[];
  engines: WorkflowEngine[];
}

export type WorkflowAnswers = Record<string, string | string[]>;

/** `POST /api/workflows/preview`: what a setup would create and do. Nothing was written. */
export interface WorkflowPreview {
  definition: WorkflowDefinition;
  answers: WorkflowAnswers;
  ready: boolean;
  needs: WorkflowNeed[];
  engines: WorkflowEngine[];
  run_now: boolean;
  engine?: string;
  /** The project it would create; null when it runs in a folder you chose (#2610). */
  project?: { name: string; folder?: string; id?: string } | null;
  /** A mission item: the projects that have its playbook deployed, each ready or why not. */
  projects?: { id: string; name: string; ready: boolean; reason: string }[];
  folder?: string;
  /** Where its own files go inside a chosen folder (relative to it); null in its own project. */
  files?: string | null;
  lines?: string[];
  /** Every object this one confirmation creates or uses, in the order the page lists them. */
  blocks?: WorkflowBlock[];
  /** The item's specialist (#2653): part of this setup or not, and why not. Absent: it has none. */
  specialist?: { title: string; state: "new" | "reused" | "off" | "unavailable"; why?: string };
  bound_digest?: string;
}

export type WorkflowStatus =
  | "on"
  | "off"
  | "paused"
  | "failing"
  | "changed"
  | "needs_confirm"
  | "missing"
  | "setup_unfinished";

export interface WorkflowResult {
  run_id: string;
  at: number;
  result_class: "ok" | "failed" | "skipped" | "pending" | string;
  reason: string;
  session_key: string | null;
  /** Its session is still open: the run is in progress, or waits on a request. */
  open?: boolean;
  /** "asked": it asked to use a tool (at `request_at`) and nobody answered yet; "refused": a
   *  request waited `request_wait_minutes` with no answer and was refused, which stopped the run. */
  request?: "asked" | "refused" | null;
  request_at?: number | null;
  request_wait_minutes?: number;
  /** Why the duration limit stopped it ("stopped after 45 minutes"), or "". */
  stopped?: string;
  /** Its agent stopped with an error before finishing (a usage limit, a lost sign-in): what its
   *  client said, one line, possibly empty. `null`/absent when that did not happen. */
  agent_error?: string | null;
  result: { kind: "report" | "artifact"; text: string } | null;
  artifact?: { id: string; title: string };
}

export interface WorkflowDrift {
  part: string;
  detail: string;
  missing: boolean;
  /** New runs are paused until the operator confirms what it does now. */
  confirm: boolean;
  lines?: string[];
  scope_digest?: string;
}

export interface WorkflowPart {
  step: string;
  label: string;
  state: "done" | "started" | "todo" | "skipped";
}

export interface Workflow {
  id: string;
  definition_id: string;
  title: string;
  state: "installing" | "partial" | "ready" | "removed";
  status: WorkflowStatus;
  error: string;
  engine: string;
  project_id: string | null;
  automation_id: string | null;
  folder: string;
  /** Set when it runs in a folder you chose, without a project: its own subfolder there. */
  files?: string | null;
  trigger: Trigger | null;
  paused_reason: string;
  next_run_at: number | null;
  /** "" (none asked), "started", "uncertain" (may have started; never started twice), "failed". */
  first_run: string;
  latest: WorkflowResult | null;
  drift: WorkflowDrift | null;
  limits: WorkflowLimits;
  created_at: number;
  /** #2653: the prompt template its instructions are; null for one set up before then. */
  template_id?: string | null;
  // detail only
  answers?: WorkflowAnswers;
  /** #2653: false when its automation was changed in a way this page's Change form cannot show. */
  change_here?: boolean;
  definition?: WorkflowDefinition | null;
  parts?: WorkflowPart[];
  in_progress?: boolean;
}

/** `POST /api/workflows/{id}/template[/preview]` (#2653): moving an older setup's text into a
 *  prompt template. `lines` are what the automation would do afterwards, in the server's words. */
export interface WorkflowTemplateMove {
  done: boolean;
  lines?: string[];
  bound_digest?: string;
  template_id?: string;
  automation_id?: string;
}

export interface WorkflowChangePreview {
  answers: WorkflowAnswers;
  lines: string[];
  bound_digest: string;
}

export interface WorkflowRemoved {
  removed: boolean;
  kept: { project_id: string | null; folder: string };
  active_session?: string | null;
}

/** What a setup sends. `request_id` is made once per open form: sending it twice is one workflow. */
export interface WorkflowSetupBody {
  definition_id: string;
  request_id: string;
  answers: WorkflowAnswers;
  engine?: string;
  run_now?: boolean;
}
