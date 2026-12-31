/** What the builder does to a workflow's steps (#3013): place, copy, paste, remove. Pure. A
 *  reference that would point at a step that isn't there is dropped and named, never re-pointed. */
import { t } from "../../lib/i18n/runtime";
import type { FlowNode, Positions } from "../../types/flowNodes";
import { ancestors, freshId, newStep, type Step } from "./playbookDraft";
import { graphLayout } from "./playbookGraph";

/** The server's bound (`flow_layout.COORD_MAX`). */
export const COORD_MAX = 20_000;
export const NODE_W = 224;
export const NODE_H = 136;
const GAP_X = 300;
const GAP_Y = 180;

export type LostKind = "rework" | "distinct" | "output";
export interface Lost {
  title: string;
  kinds: LostKind[];
}
export interface Clip {
  steps: Step[];
  positions: Positions;
}

const clamp = (n: number) => Math.round(Math.max(-COORD_MAX, Math.min(COORD_MAX, n)));

/** The nearest place at or below (x, y) that covers no other step. */
export function free([x, y]: [number, number], taken: [number, number][]): [number, number] {
  let at = y;
  while (taken.some(([tx, ty]) => Math.abs(tx - x) < NODE_W && Math.abs(ty - at) < GAP_Y)) at += 20;
  return [clamp(x), clamp(at)];
}

/** Where every step lies: its stored place, else the automatic one, moved off a placed step. */
export function placeSteps(steps: Step[], stored: Positions = {}): Positions {
  const auto = graphLayout(steps).positions;
  const out: Positions = {};
  for (const s of steps) if (stored[s.id]) out[s.id] = stored[s.id];
  const placed = Object.keys(out).length > 0;
  for (const s of steps) {
    if (out[s.id]) continue;
    const { x, y } = auto.get(s.id)!;
    out[s.id] = placed ? free([x, y], Object.values(out)) : [x, y];
  }
  return out;
}

/** The place right of `source`, or below everything. */
export function placeAfter(positions: Positions, source?: string): [number, number] {
  const all = Object.values(positions);
  if (source && positions[source]) return free([positions[source][0] + GAP_X, positions[source][1]], all);
  if (!all.length) return [0, 80];
  return [clamp(Math.min(...all.map((p) => p[0]))), clamp(Math.max(...all.map((p) => p[1])) + GAP_Y)];
}

/** The step a catalog part becomes. A specialist gives its skills and grade, never its name as who
 *  does it: any specialist with them may take the step. */
export function stepFromPart(part: FlowNode): Step {
  const step = newStep();
  const kind = part.step!.actor.kind;
  step.actor =
    kind === "external" ? { kind, label: t("playbookEditor.step.externalDefault") } : { kind };
  if (part.label) step.title = part.label;
  if (kind === "agent")
    step.role = { ...part.step!.role, skills: [...(part.step!.role?.skills ?? [])] };
  if (kind === "none") delete step.checklist;
  return step;
}

const TOKEN = /^\{\{steps\.([^.}]+)\.([^.}]+)\}\}$/;

/** `steps` with every reference to a step outside them removed. Rework and step outputs need their
 *  step to come before, so they also go when the arrows between are gone. With `was`, only what
 *  held there is dropped: a reference that was already open stays the operator's to see. */
function dropReferences(steps: Step[], was?: Step[]): { steps: Step[]; lost: Lost[] } {
  const here = new Set(steps.map((s) => s.id));
  const gone = (id: string) => !here.has(id) && (!was || was.some((s) => s.id === id));
  const wired = steps.map((s) =>
    s.after?.some(gone) ? { ...s, after: s.after.filter((id) => !gone(id)) } : s,
  );
  const lost: Lost[] = [];
  const out = wired.map((s) => {
    const before = ancestors(wired, s.id);
    const held = was && ancestors(was, s.id);
    const broken = (id: string) => !before.has(id) && (!held || held.has(id));
    const kinds = new Set<LostKind>();
    const next = { ...s };
    if (s.rework && broken(s.rework.to)) {
      delete next.rework;
      kinds.add("rework");
    }
    if (s.distinct_from?.some((d) => gone(d.step))) {
      next.distinct_from = s.distinct_from.filter((d) => !gone(d.step));
      if (!next.distinct_from.length) delete next.distinct_from;
      kinds.add("distinct");
    }
    const checklist = s.checklist?.map((item) => {
      const args = Object.entries(item.probe_args ?? {});
      const kept = args.filter(([, v]) => {
        const from = typeof v === "string" ? TOKEN.exec(v)?.[1] : undefined;
        return from === undefined || !broken(from);
      });
      if (kept.length === args.length) return item;
      kinds.add("output");
      return { ...item, probe_args: Object.fromEntries(kept) };
    });
    if (!kinds.size) return s;
    if (checklist) next.checklist = checklist;
    lost.push({ title: s.title, kinds: [...kinds] });
    return next;
  });
  return { steps: out, lost };
}

export function removeSteps(steps: Step[], ids: string[]): { steps: Step[]; lost: Lost[] } {
  const gone = new Set(ids);
  return dropReferences(
    steps.filter((s) => !gone.has(s.id)),
    steps,
  );
}

export function copySteps(steps: Step[], ids: string[], positions: Positions): Clip {
  const wanted = new Set(ids);
  const picked = steps.filter((s) => wanted.has(s.id));
  return {
    steps: structuredClone(picked),
    positions: Object.fromEntries(picked.map((s) => [s.id, positions[s.id]])),
  };
}

/** The clip's steps with new ids, added to `steps`. Arrows between the copied steps stay. */
export function pasteSteps(
  steps: Step[],
  positions: Positions,
  clip: Clip,
): { steps: Step[]; positions: Positions; ids: string[]; lost: Lost[] } {
  const inner = dropReferences(structuredClone(clip.steps));
  const ids = new Map(clip.steps.map((s) => [s.id, freshId("step")]));
  const copies = inner.steps.map((s) => {
    // A check's key is unique in the whole workflow, not only in its step.
    const keys = new Map((s.checklist ?? []).map((i) => [i.key, freshId("check")]));
    const copy: Step = { ...s, id: ids.get(s.id)! };
    if (s.after) copy.after = s.after.map((id) => ids.get(id)!);
    if (s.rework)
      copy.rework = {
        ...s.rework,
        to: ids.get(s.rework.to)!,
        when: keys.get(s.rework.when) ?? s.rework.when,
      };
    if (s.distinct_from)
      copy.distinct_from = s.distinct_from.map((d) => ({ ...d, step: ids.get(d.step)! }));
    if (s.checklist)
      copy.checklist = s.checklist.map((item) => ({
        ...item,
        key: keys.get(item.key)!,
        ...(item.probe_args && {
          probe_args: Object.fromEntries(
            Object.entries(item.probe_args).map(([k, v]) => {
              const m = typeof v === "string" ? TOKEN.exec(v) : null;
              return [k, m ? `{{steps.${ids.get(m[1])}.${m[2]}}}` : v];
            }),
          ),
        }),
      }));
    return copy;
  });
  // The copies keep their shape and move together until none lies on another step's place.
  const taken = Object.values(positions);
  let by = 0;
  const from = Object.values(clip.positions);
  do by += 40;
  while (from.some(([x, y]) => taken.some(([tx, ty]) => Math.abs(tx - x - by) < 20 && Math.abs(ty - y - by) < 20)));
  const placed: Positions = { ...positions };
  for (const [old, [x, y]] of Object.entries(clip.positions))
    placed[ids.get(old)!] = [clamp(x + by), clamp(y + by)];
  return { steps: [...steps, ...copies], positions: placed, ids: copies.map((s) => s.id), lost: inner.lost };
}
