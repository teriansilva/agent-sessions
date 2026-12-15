/** First-run setup's workflow step (#2624): what it needs to know without React. */
import type { WorkflowDefinition, WorkflowNeed } from "../../types/workflows";

/** The folder first-run setup offers to make under the home directory. */
export const DEFAULT_PROJECTS_FOLDER = "BattleLab";

/** Every distinct missing thing across the definitions, in the order first seen. */
export function allNeeds(definitions: WorkflowDefinition[]): WorkflowNeed[] {
  const seen = new Map<string, WorkflowNeed>();
  for (const d of definitions) for (const n of d.needs ?? []) if (!seen.has(n.code)) seen.set(n.code, n);
  return [...seen.values()];
}
