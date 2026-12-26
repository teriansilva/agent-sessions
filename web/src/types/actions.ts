/** Library → Actions (#2248 P1): `GET /api/actions`, shaped like `actions/registry.gallery()`.
 *  A manifest is data only; nothing here runs anything. */

/** How far an action's effect reaches, least to most. A CLASS, never a state. */
export type ActionEffect = "read" | "notify" | "write-battlelab" | "write-external" | "run-local";

export interface ActionInput {
  name: string;
  type: string;
  label: string;
  required: boolean;
  choices?: string[];
  many?: boolean;
}

export interface ActionOutput {
  name: string;
  type: string;
  label: string;
}

/** A requirement and whether it holds now. `ok: null` = not checkable here (it depends on a choice
 *  made in the wizard: which project, session or reviewer), never "missing". */
export interface ActionRequirement {
  id: string;
  words: string;
  ok: boolean | null;
  detail: string;
  /** Where it is set up: a Settings section id (`settingsTabs.ts`), when there is one. */
  setup?: string;
}

export interface ActionEntry {
  id: string;
  label: string;
  category: string;
  description: string;
  effect: ActionEffect;
  executor: string;
  triggers: string[];
  inputs: ActionInput[];
  outputs: ActionOutput[];
  requires: ActionRequirement[];
  available: boolean;
  /** How many automations use it; `null` when the automations could not be read. */
  used_by: number | null;
}

export interface ActionGallery {
  actions: ActionEntry[];
  categories: { id: string; label: string }[];
  effects: { id: ActionEffect; level: number; label: string }[];
}

/** `GET /api/actions/procedures` (#2221 P3): what "Run a playbook" may run in a project. For each
 *  ready procedure: the inputs a pull request may pick (and the repositories each narrows within),
 *  the team the specialist pool gives it now, and the lines a consent to that team would show. */
export interface ActionProcedure {
  flow_id: string;
  title: string;
  description: string;
  ready: boolean;
  reason: string | null;
  variables: Record<string, string[]>;
  team: Record<string, { id: string; version: number }> | null;
  team_reason: string | null;
  lines: string[];
}
export interface ActionProcedures {
  project_id: string;
  playbook: { id: string; name: string; revision: string } | null;
  reason: string | null;
  /** Whether this install lets a run start without your approval of its plan. */
  unattended: boolean;
  procedures: ActionProcedure[];
}

/** `GET /api/actions/scripts` (#2248 P3): what "Run a script" may pick in a project's folder. */
export interface ActionScripts {
  folder: string;
  scripts: { path: string; size: number }[];
  truncated: boolean;
}
