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
