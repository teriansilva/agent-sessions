/** Where the mission flow's nodes go (#2795). Positions only: a step's objective, its level (the
 *  longest path over `after`, the playbook editor's own function) and its place in the plan's
 *  order. Nothing here reads a state, so a poll that changes states never re-arranges the
 *  picture; `flowKey` is what the layout is memoised on. */
import { stepLevels } from "../playbooks/playbookGraph";

export type FlowStep = {
  id: string;
  objective: string;
  after: string[];
  rework_edge?: { to: string } | null;
};
export type FlowObjectiveFact = { id: string; title: string; after: string[] };

export type FlowRule = {
  /** The step that carries the rule, and the step it sends work back to. */
  from: string;
  to: string;
  /** The columns the dashed line spans, 1-based grid lines; null spans the whole flow (a flow
   *  wider than `MAX_COLUMNS` wraps, and a line cannot follow a wrap). */
  span: [number, number] | null;
};

export type FlowObjective = {
  id: string;
  /** 1-based, in the objectives' order. */
  number: number;
  title: string | null;
  /** The numbers of the objectives this one comes after. */
  after: number[];
  /** Step ids by level; ids on one level are parallel, in the plan's order. */
  levels: string[][];
  columns: number;
  rules: FlowRule[];
};

/** Past this many levels the columns wrap onto further rows inside the card. */
export const MAX_COLUMNS = 5;

/** Everything the layout depends on, and nothing else: ids, objectives, `after`, rule targets. */
export function flowKey(
  steps: FlowStep[],
  objectives: FlowObjectiveFact[] | undefined,
): string {
  return JSON.stringify([
    steps.map((s) => [s.id, s.objective, s.after, s.rework_edge?.to ?? null]),
    (objectives ?? []).map((o) => [o.id, o.title, o.after]),
  ]);
}

export function flowLayout(
  steps: FlowStep[],
  objectives: FlowObjectiveFact[] | undefined,
): FlowObjective[] {
  // The objectives' order is the plan's; one the read does not name follows, in step order.
  const order = (objectives ?? []).map((o) => o.id);
  for (const s of steps) if (!order.includes(s.objective)) order.push(s.objective);
  const facts = new Map((objectives ?? []).map((o) => [o.id, o]));
  const shown = order.filter((id) => steps.some((s) => s.objective === id));
  return shown.map((id, i) => {
    const mine = steps.filter((s) => s.objective === id);
    const { levels: level } = stepLevels(mine);
    const levels: string[][] = [];
    for (const s of mine) (levels[level.get(s.id)!] ??= []).push(s.id);
    const columns = Math.min(levels.length, MAX_COLUMNS);
    const rules: FlowRule[] = [];
    for (const s of mine) {
      const to = s.rework_edge?.to;
      if (!to || !level.has(to)) continue;
      const [a, b] = [level.get(to)!, level.get(s.id)!].sort((x, y) => x - y);
      rules.push({
        from: s.id,
        to,
        span: levels.length <= MAX_COLUMNS ? [a + 1, b + 2] : null,
      });
    }
    return {
      id,
      number: i + 1,
      title: facts.get(id)?.title ?? null,
      after: (facts.get(id)?.after ?? [])
        .map((a) => shown.indexOf(a) + 1)
        .filter((n) => n > 0),
      levels,
      columns,
      rules,
    };
  });
}
