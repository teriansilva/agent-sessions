/** The specialist pool (#1693, #1613 P3). A specialist is a job: title, skills, a preselected engine,
 *  model and effort, and a capacity. Versions are immutable; the grade is derived from the model
 *  through the operator's model→grade map, never typed. */
import type { CLASS_LABEL } from "../components/specialists/scope";

export type Grade = "fast" | "strong" | "frontier";

export interface SpecialistSkill {
  id: string;
  /** The skills library revision the version pins. */
  revision: string;
}

/** A built-in tool class a scope allows or blocks (#2715): the keys of `CLASS_LABEL`, which are
 *  the server's wire names. Kept there, once, so the names are never repeated as bare strings. */
export type ToolClass = keyof typeof CLASS_LABEL;

/** A specialist's scope (#2715): which MCP servers and which of its agent's built-in tool classes
 *  a launch gets. Optional; absent = unrestricted. Capability selection, not a sandbox. */
export interface SpecialistScope {
  /** Allowlist of MCP server names (registry names and BattleLab's own). Absent = not limited. */
  mcp_servers?: string[];
  /** Exactly one of allow / deny over the tool classes. Absent = not limited. */
  tools?: { allow: ToolClass[] } | { deny: ToolClass[] };
}

export interface SpecialistVersion {
  version: number;
  title: string;
  summary: string;
  skills: SpecialistSkill[];
  engine: string;
  model: string;
  effort: string | null;
  capacity: number;
  scope?: SpecialistScope;
  created_at: number;
}

export interface Specialist {
  id: string;
  revision: number;
  archived: boolean;
  current: SpecialistVersion;
  /** Derived server-side from `model_grades`; `null` = ungraded. */
  grade: Grade | null;
  /** Live instances holding a capacity reservation now (0 until reservations land, S4). */
  live: number;
  /** Pinned skill ids the library no longer has. */
  skills_missing: string[];
  /** Pinned skill ids the library has at a different revision: saving a new version re-pins. */
  skills_outdated: string[];
  /** Slots reconcile could not prove free (#1693 S4): the operator may release them. */
  held?: {
    reservation_id: string;
    session_key: string;
    reason: string;
    since: number;
    attempt: number;
    rev: number;
  }[];
}

export interface SpecialistTemplate {
  id: string;
  title: string;
  summary: string;
  skills: string[];
  grade: Grade;
}

export interface SpecialistList {
  specialists: Specialist[];
  templates: SpecialistTemplate[];
  /** `pool.max_instances` and how many instances hold a reservation now (S4; absent before). */
  max_instances?: number;
  live_total?: number;
  /** #2422: the pool slots kept for automations (the stored pref), and what is in force
   *  (`min(reserved, max_instances)`). */
  reserved_automations?: number;
  reserved_effective?: number;
  /** What a scope may name, and which `tools.mcp` kinds enforce one (#2715). */
  scope?: {
    classes: ToolClass[];
    builtin_servers: string[];
    enforcing_kinds: string[];
  };
}

export interface SpecialistDetail extends Specialist {
  versions: SpecialistVersion[];
}

export interface SpecialistDraft {
  title: string;
  summary: string;
  skills: SpecialistSkill[];
  engine: string;
  model: string;
  effort: string | null;
  capacity: number;
  scope?: SpecialistScope;
}

/** What pins which version of a specialist (#2670), read from the stores that hold the pins. An
 *  update goes through the user's own route; a session is never updated. */
export interface UsageUpdate {
  available: boolean;
  /** Why not, when `available` is false. */
  reason: string;
}

export interface UsageMission {
  kind: "mission";
  id: string;
  label: string;
  step: string;
  step_title: string;
  role: "assigned" | "alternate";
  version: number;
  current: boolean;
  state: string;
  plan_revision: number;
  /** The approval in force covers this plan revision. */
  approved: boolean;
  /** The plan revision the approval in force covers, or null when none is in force. */
  approved_revision: number | null;
  /** A per-mission model override on the step: an update clears it (the `assign` op). */
  override: boolean;
  update: UsageUpdate;
}

export interface UsageAutomation {
  kind: "automation";
  id: string;
  label: string;
  /** The oldest version this automation pins of the specialist. */
  version: number;
  /** Every version it pins (a playbook run may name the specialist for several steps). */
  versions: number[];
  current: boolean;
  /** `start_session`, or `team:<step>` for each Run-a-playbook step. */
  where: string[];
  pins: { where: string; version: number }[];
  state: string;
  revision: number;
  update: UsageUpdate;
}

export interface UsageSession {
  kind: "session";
  id: string;
  label: string;
  version: number;
  current: boolean;
  state: string;
  update: UsageUpdate;
}

export interface UsageGroup<T> {
  rows: T[];
  /** Records that could not be read: the list may be incomplete. */
  skipped?: number;
  /** The store could not be read: never shown as "unused". */
  unavailable?: string;
}

export interface SpecialistUsage {
  specialist: string;
  current_version: number;
  archived: boolean;
  groups: {
    missions: UsageGroup<UsageMission>;
    automations: UsageGroup<UsageAutomation>;
    sessions: UsageGroup<UsageSession>;
  };
}
