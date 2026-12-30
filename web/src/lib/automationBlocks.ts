/** Where an automation's building blocks are opened, and the words for where it came from
 *  (#2653). Pure: the component that shows them is `components/automations/BuildingBlocks`. */
import {
  PLAYBOOKS_PATH,
  SKILLS_PATH,
  TEMPLATES_PATH,
  playbookPath,
  projectPath,
  specialistPath,
  webhookPath,
} from "./routes";
import { formatDate } from "./i18n/format";
import { keep, type Said } from "./i18n/said";
import type { Automation, AutomationBlock, AutomationMadeFrom } from "../types/automations";

type T = (id: string, values?: Record<string, unknown>) => string;

/** Each kind's word and its link's label (the label names the block). */
export const BLOCK_KINDS: Record<AutomationBlock["kind"], { word: (t: T) => string; open: (t: T, name: string) => string }> = {
  template: {
    word: (t) => t("automations.blocks.kind.template"),
    open: (t, name) => t("automations.blocks.open.template", { name }),
  },
  specialist: {
    word: (t) => t("automations.blocks.kind.specialist"),
    open: (t, name) => t("automations.blocks.open.specialist", { name }),
  },
  skill: { word: (t) => t("automations.blocks.kind.skill"), open: (t, name) => t("automations.blocks.open.skill", { name }) },
  playbook: {
    word: (t) => t("automations.blocks.kind.playbook"),
    open: (t, name) => t("automations.blocks.open.playbook", { name }),
  },
  webhook: {
    word: (t) => t("automations.blocks.kind.webhook"),
    open: (t, name) => t("automations.blocks.open.webhook", { name }),
  },
  project: {
    word: (t) => t("automations.blocks.kind.project"),
    open: (t, name) => t("automations.blocks.open.project", { name }),
  },
  folder: { word: (t) => t("automations.blocks.kind.folder"), open: (t, name) => t("automations.blocks.open.folder", { name }) },
};

/** Where a block is opened. `null` for a plain folder: it has no page of its own. */
export function blockPath(b: AutomationBlock): string | null {
  switch (b.kind) {
    case "template":
      return `${TEMPLATES_PATH}/${encodeURIComponent(b.id)}`;
    case "specialist":
      return specialistPath(b.id);
    case "skill":
      return `${SKILLS_PATH}/${encodeURIComponent(b.id)}`;
    case "playbook":
      return b.id ? playbookPath(b.id) : PLAYBOOKS_PATH;
    case "webhook":
      return webhookPath(b.id);
    case "project":
      return projectPath(b.id);
    default:
      return null;
  }
}

export function madeFromWords(m: AutomationMadeFrom): string {
  const day = formatDate(m.at * 1000, { day: "numeric", month: "short", year: "numeric" });
  return `the workflow gallery item “${m.title}”, on ${day}`;
}

/** The automations whose message is this template, by the server's own answer (`blocks`): it
 *  knows every place an action keeps its message (a session's, a mission's instruction, a
 *  plugin's). An answer from before blocks existed is read from the message. */
export function automationsUsing(templateId: string, all: Automation[]): Automation[] {
  return all.filter((a) => {
    if (a.blocks) return a.blocks.some((b) => b.kind === "template" && b.id === templateId);
    const action = a.action as { message?: { template_id?: string } } | null;
    return action?.message?.template_id === templateId;
  });
}

/** The prompt template the workflow gallery made for this automation, when it still sends it and
 *  no other automation in `all` does: the one Delete may offer to remove too. The server decides
 *  again at deletion; this only decides whether the question is asked. */
export function removableTemplate(a: Automation, all: Automation[]): { id: string; name: string } | null {
  const tid = a.made_from?.template_id;
  if (!tid) return null;
  if (automationsUsing(tid, all).some((x) => x.id !== a.id)) return null;
  if (!automationsUsing(tid, [a]).length) return null;
  const block = (a.blocks ?? []).find((b) => b.kind === "template" && b.id === tid);
  return block && !block.missing ? { id: tid, name: block.name } : null;
}

/** What a delete did with the template, for the notice. Empty when it was not asked. */
export function templateOutcome(r: { template?: string; template_reason?: string }): Said {
  if (r.template === "deleted") return keep("automations.list.templateDeleted");
  if (r.template === "kept")
    return keep("automations.list.templateKept", {
      reason: r.template_reason ?? keep("automations.list.templateInUse"),
    });
  return "";
}

const STAY_WORDS: Record<string, string> = {
  template: "prompt template",
  specialist: "specialist",
  skill: "skill",
  playbook: "playbook",
  webhook: "webhook",
  project: "project",
  folder: "folder and its files",
};

/** The kinds of block an automation uses, as words: what a delete leaves in place. */
export function stayWords(a: Automation): string {
  const kinds = [...new Set((a.blocks ?? []).map((b) => STAY_WORDS[b.kind] ?? b.kind))];
  return kinds.length > 1 ? `${kinds.slice(0, -1).join(", ")} and ${kinds[kinds.length - 1]}` : (kinds[0] ?? "");
}
