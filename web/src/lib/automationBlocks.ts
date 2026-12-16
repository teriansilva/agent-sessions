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
import type { Automation, AutomationBlock, AutomationMadeFrom } from "../types/automations";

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
