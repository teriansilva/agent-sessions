/** A specialist's scope (#2715): its copy and the small state rules the editor, the card and the
 *  session rail share. The scope picks MCP servers and the agent's BUILT-IN tool classes; it does
 *  not narrow what an allowed MCP server itself does, and it is not a sandbox — the copy says so. */
import { t } from "../../lib/i18n/runtime";
import type { SpecialistScope, ToolClass } from "../../types/specialists";

/** Each class by its wire name, in display order. The keys ARE the classes (`ToolClass`); the
 *  words are getters, read in the active language at use time, and never the key. */
export const CLASS_LABEL = {
  shell: {
    get label() {
      return t("specialistTerms.scope.class.shell.label");
    },
    get hint() {
      return t("specialistTerms.scope.class.shell.hint");
    },
  },
  file_read: {
    get label() {
      return t("specialistTerms.scope.class.fileRead.label");
    },
    get hint() {
      return t("specialistTerms.scope.class.fileRead.hint");
    },
  },
  file_write: {
    get label() {
      return t("specialistTerms.scope.class.fileWrite.label");
    },
    get hint() {
      return t("specialistTerms.scope.class.fileWrite.hint");
    },
  },
  web: {
    get label() {
      return t("specialistTerms.scope.class.web.label");
    },
    get hint() {
      return t("specialistTerms.scope.class.web.hint");
    },
  },
  subagents: {
    get label() {
      return t("specialistTerms.scope.class.subagents.label");
    },
    get hint() {
      return t("specialistTerms.scope.class.subagents.hint");
    },
  },
} as const satisfies Record<string, { label: string; hint: string }>;

export const CLASS_ORDER = Object.keys(CLASS_LABEL) as ToolClass[];

/** How a list inside a sentence names each class ("built-in tools: read files, web"). */
const IN_LIST: Record<ToolClass, () => string> = {
  shell: () => t("specialistTerms.scope.class.shell.inList"),
  file_read: () => t("specialistTerms.scope.class.fileRead.inList"),
  file_write: () => t("specialistTerms.scope.class.fileWrite.inList"),
  web: () => t("specialistTerms.scope.class.web.inList"),
  subagents: () => t("specialistTerms.scope.class.subagents.inList"),
};

/** What each of BattleLab's own servers is for, by its server name (getters: the active
 *  language). */
export const BUILTIN_HINT: Record<string, string> = {
  get battlelab_memory() {
    return t("specialistTerms.scope.builtin.memory");
  },
  get battlelab_secrets() {
    return t("specialistTerms.scope.builtin.secrets");
  },
  get battlelab_hq() {
    return t("specialistTerms.scope.builtin.hq");
  },
  get battlelab_shelf() {
    return t("specialistTerms.scope.builtin.shelf");
  },
  get battlelab_artifacts() {
    return t("specialistTerms.scope.builtin.artifacts");
  },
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
  return list.map((c) => IN_LIST[c]()).join(", ");
}

/** One line for the editor and the card's title attribute. */
export function scopeSummary(scope: SpecialistScope | undefined | null): string {
  if (!hasScope(scope)) {
    return t("specialistTerms.scope.summary.unrestricted");
  }
  const parts: string[] = [];
  if (scope.mcp_servers !== undefined) {
    parts.push(
      scope.mcp_servers.length
        ? t("specialistTerms.scope.summary.servers", { servers: scope.mcp_servers.join(", ") })
        : t("specialistTerms.scope.summary.noServers"),
    );
  } else {
    parts.push(t("specialistTerms.scope.summary.everyServer"));
  }
  const allowed = allowedClasses(scope);
  if (allowed === null) parts.push(t("specialistTerms.scope.summary.everyTool"));
  else {
    const off = CLASS_ORDER.filter((c) => !allowed.includes(c));
    parts.push(
      allowed.length
        ? t("specialistTerms.scope.summary.tools", { tools: names(allowed) })
        : t("specialistTerms.scope.summary.noTools"),
    );
    if (off.length) parts.push(t("specialistTerms.scope.summary.unavailable", { tools: names(off) }));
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
