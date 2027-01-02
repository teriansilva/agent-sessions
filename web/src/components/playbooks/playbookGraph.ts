/** Presentation-only layout; dependency edits preserve the complete shared flow draft. */
import { t } from "../../lib/i18n/runtime";
import { keep, said, type Said } from "../../lib/i18n/said";
import type { Step } from "./playbookDraft";

export const isNote = (step: Step) =>
  step.actor.kind === "none" && !step.checklist?.length;

/** Why `source → target` can't be added, as a kept message ("" when it can). */
export function dependencyProblem(
  steps: Step[],
  source: string,
  target: string,
): Said {
  const from = steps.find((s) => s.id === source);
  const to = steps.find((s) => s.id === target);
  if (!from || !to) return keep("playbooks.graph.missing");
  if (source === target) return keep("playbooks.graph.self");
  if (isNote(from)) return keep("playbooks.graph.note");
  if (to.after?.includes(source)) return keep("playbooks.graph.exists");
  const seen = new Set<string>();
  const pending = [source];
  while (pending.length) {
    const id = pending.pop()!;
    if (id === target)
      return keep("playbooks.graph.cycle");
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...(steps.find((s) => s.id === id)?.after ?? []));
  }
  return "";
}

/** {@link dependencyProblem} in the active language. */
export function dependencyError(
  steps: Step[],
  source: string,
  target: string,
): string {
  return said(t, dependencyProblem(steps, source, target));
}

/** Each step's level: the longest path over `after` that reaches it. Steps a cycle keeps from
 *  being placed share one level past the last; `cyclic` says there were some. Shared with the
 *  mission page's flow (#2795), which reads levels only. */
export function stepLevels(steps: { id: string; after?: string[] }[]) {
  const remaining = new Set(steps.map((s) => s.id));
  const levels = new Map<string, number>();
  const ids = new Set(remaining);
  // Bounded by the flow's 30-step contract. Invalid drafts still render every node.
  for (let pass = 0; pass < steps.length; pass++) {
    let changed = false;
    for (const s of steps) {
      if (!remaining.has(s.id)) continue;
      const parents = (s.after ?? []).filter((id) => ids.has(id));
      if (parents.some((id) => !levels.has(id))) continue;
      levels.set(
        s.id,
        Math.max(-1, ...parents.map((id) => levels.get(id)!)) + 1,
      );
      remaining.delete(s.id);
      changed = true;
    }
    if (!changed) break;
  }
  const cyclic = remaining.size > 0;
  const fallback = Math.max(-1, ...levels.values()) + 1;
  for (const id of remaining) levels.set(id, fallback);
  return { levels, cyclic };
}

export const NODE_H = 136;
const PORT_H = 26;
/** How tall a step is drawn: what it gets and has takes a row each (#3054). */
export function nodeHeight(step: Step): number {
  const rows = (step.takes?.length ?? 0) + (step.gives?.length ?? 0) + (step.outputs?.length ?? 0);
  return NODE_H + (rows ? rows * PORT_H + 12 : 0);
}

export function graphLayout(steps: Step[]) {
  const ids = new Set(steps.map((s) => s.id));
  const missing = steps.some(
    (s) =>
      (s.after ?? []).some((id) => !ids.has(id)) ||
      (s.rework && !ids.has(s.rework.to)),
  );
  const { levels, cyclic } = stepLevels(steps);
  const tops = new Map<number, number>();
  const positions = new Map<string, { x: number; y: number }>();
  for (const s of steps) {
    const level = levels.get(s.id)!;
    const y = tops.get(level) ?? 80;
    positions.set(s.id, { x: level * 300, y });
    tops.set(level, y + nodeHeight(s) + 84);
  }
  return { positions, cyclic, missing };
}
