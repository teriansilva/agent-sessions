/** A specialist's scope (#2715): its copy and the small state rules the editor, the card and the
 *  session rail share. The scope picks MCP servers and the agent's BUILT-IN tool classes; it does
 *  not narrow what an allowed MCP server itself does, and it is not a sandbox — the copy says so. */
import type { SpecialistScope, ToolClass } from "../../types/specialists";

/** Each class by its wire name, in display order. The keys ARE the classes (`ToolClass`). */
export const CLASS_LABEL = {
  shell: { label: "Shell", hint: "Run commands" },
  file_read: { label: "Read files", hint: "Read, search" },
  file_write: { label: "Write files", hint: "Edit, write, worktrees" },
  web: { label: "Web", hint: "Fetch, search" },
  subagents: { label: "Subagents", hint: "Tasks, agents, schedules" },
} as const satisfies Record<string, { label: string; hint: string }>;

export const CLASS_ORDER = Object.keys(CLASS_LABEL) as ToolClass[];

/** What each of BattleLab's own servers is for, by its server name. */
export const BUILTIN_HINT: Record<string, string> = {
  battlelab_memory: "project memory",
  battlelab_secrets: "secrets",
  battlelab_hq: "report to HQ",
  battlelab_shelf: "mission deliveries",
  battlelab_artifacts: "publish files",
};

export function hasScope(scope: SpecialistScope | undefined | null): scope is SpecialistScope {
  return !!scope && (scope.mcp_servers !== undefined || scope.tools !== undefined);
}

/** The tool classes a launch may use, or null when tools are not limited. */
export function allowedClasses(scope: SpecialistScope | undefined | null): ToolClass[] | null {
  const tools = scope?.tools;
  if (!tools) return null;
  if ("allow" in tools) return CLASS_ORDER.filter((c) => tools.allow.includes(c));
  return CLASS_ORDER.filter((c) => !tools.deny.includes(c));
}

function names(list: ToolClass[]): string {
  return list.map((c) => CLASS_LABEL[c].label.toLowerCase()).join(", ");
}

/** One line for the editor and the card's title attribute. */
export function scopeSummary(scope: SpecialistScope | undefined | null): string {
  if (!hasScope(scope)) {
    return "Unrestricted: every MCP server enabled for its project and every built-in tool its agent offers";
  }
  const parts: string[] = [];
  if (scope.mcp_servers !== undefined) {
    parts.push(
      scope.mcp_servers.length
        ? `MCP servers: ${scope.mcp_servers.join(", ")}`
        : "No MCP servers: only its own skills",
    );
  } else {
    parts.push("every MCP server enabled for its project");
  }
  const allowed = allowedClasses(scope);
  if (allowed === null) parts.push("every built-in tool");
  else {
    const off = CLASS_ORDER.filter((c) => !allowed.includes(c));
    parts.push(allowed.length ? `built-in tools: ${names(allowed)}` : "no built-in tools");
    if (off.length) parts.push(`unavailable: ${names(off)}`);
  }
  return parts.join(" · ");
}

/** The scope to send: undefined when nothing is limited (the server stores no scope then). */
export function normalised(scope: SpecialistScope | undefined): SpecialistScope | undefined {
  if (!hasScope(scope)) return undefined;
  const out: SpecialistScope = {};
  if (scope.mcp_servers !== undefined) out.mcp_servers = [...scope.mcp_servers].sort();
  if (scope.tools !== undefined) out.tools = scope.tools;
  return out;
}

/** Whether an agent with this `tools.mcp` kind can enforce a scope (asked of the server's list). */
export function canEnforce(kind: string | null | undefined, enforcing: string[] | undefined) {
  return !!kind && !!enforcing?.includes(kind);
}
