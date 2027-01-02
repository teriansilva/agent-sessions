/** What the builder does to a workflow's steps (#3013): place, copy, paste, remove. Pure. A
 *  reference that would point at a step that isn't there is dropped and named, never re-pointed. */
import { t } from "../../lib/i18n/runtime";
import type { FlowNode, Positions } from "../../types/flowNodes";
import { ancestors, freshId, newStep, type Step } from "./playbookDraft";
import { NODE_H, graphLayout, nodeHeight } from "./playbookGraph";
import { gets, takeName, valueWord } from "./stepValues";

/** The server's bound (`flow_layout.COORD_MAX`). */
export const COORD_MAX = 20_000;
export const NODE_W = 224;
export { NODE_H };
const GAP_X = 300;
const GAP_Y = 44;

export type LostKind = "rework" | "distinct" | "output" | "value";
export interface Lost {
  title: string;
  kinds: LostKind[];
  /** The values it no longer gets, as people read them. */
  values?: string[];
}
export interface Clip {
  steps: Step[];
  positions: Positions;
}

const clamp = (n: number) => Math.round(Math.max(-COORD_MAX, Math.min(COORD_MAX, n)));

/** A place with the height of what stands there. */
type Spot = [x: number, y: number, height?: number];
export const spots = (steps: Step[], positions: Positions): Spot[] =>
  steps.flatMap((s) => (positions[s.id] ? [[...positions[s.id], nodeHeight(s)] as Spot] : []));

/** The nearest place at or below (x, y) that covers no other step. */
export function free([x, y]: [number, number], taken: Spot[], height = NODE_H): [number, number] {
  let at = y;
  while (
    taken.some(([tx, ty, h = NODE_H]) => Math.abs(tx - x) < NODE_W && at < ty + h + GAP_Y && ty < at + height + GAP_Y)
  )
    at += 20;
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
    out[s.id] = placed ? free([x, y], spots(steps, out), nodeHeight(s)) : [x, y];
  }
  return out;
}

/** The place right of `source`, or below everything. */
export function placeAfter(positions: Positions, source?: string, steps: Step[] = []): [number, number] {
  const known = new Set(steps.map((s) => s.id));
  const all: Spot[] = [
    ...spots(steps, positions),
    ...Object.entries(positions).filter(([id]) => !known.has(id)).map(([, at]) => at as Spot),
  ];
  if (source && positions[source]) return free([positions[source][0] + GAP_X, positions[source][1]], all);
  if (!all.length) return [0, 80];
  return [clamp(Math.min(...all.map((p) => p[0]))), clamp(Math.max(...all.map((p) => p[1] + (p[2] ?? NODE_H))) + GAP_Y)];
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
 *  held there is dropped: a reference that was already open stays the operator's to see. `rewired`
 *  keeps a rework path or a check's input whose step is still there: an arrow is often taken away to
 *  be drawn again, and the save says what is missing. */
function dropReferences(steps: Step[], was?: Step[], rewired = false): { steps: Step[]; lost: Lost[] } {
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
    const cut = (id: string) => broken(id) && !(rewired && here.has(id));
    const kinds = new Set<LostKind>();
    const next = { ...s };
    if (s.rework && cut(s.rework.to)) {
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
        return from === undefined || !cut(from);
      });
      if (kept.length === args.length) return item;
      kinds.add("output");
      return { ...item, probe_args: Object.fromEntries(kept) };
    });
    const values = lostTakes(wired, s, broken, was);
    if (values.length) {
      const refs = new Set(values.map((v) => v.from));
      next.takes = s.takes!.filter((take) => !refs.has(take.from));
      if (!next.takes.length) delete next.takes;
      kinds.add("value");
    }
    if (!kinds.size) return s;
    if (checklist) next.checklist = checklist;
    lost.push({ title: s.title, kinds: [...kinds], ...(values.length && { values: values.map((v) => valueWord(t, v.name)) }) });
    return next;
  });
  return { steps: out, lost };
}

/** The values `step` gets that `broken` or their own step took away. What was already open in `was`
 *  stays the operator's to see. */
function lostTakes(steps: Step[], step: Step, broken: (id: string) => boolean, was?: Step[]) {
  if (!step.takes?.length) return [];
  const before = was?.find((s) => s.id === step.id);
  const held = new Set(was && before ? gets(was, before).filter((g) => g.value).map((g) => g.from) : []);
  return gets(steps, step)
    .filter((g) => broken(g.source) || (!g.value && (!was || held.has(g.from))))
    .map((g) => ({ from: g.from, name: g.name }));
}

/** `next` after an edit of `was` that may have taken away what a step relies on: that goes too, and
 *  is named. Only an agent hands values over or gets them. */
export function settle(next: Step[], was: Step[]): { steps: Step[]; lost: Lost[] } {
  const wiring = (a: Step, b?: Step) =>
    !b ||
    a.after !== b.after ||
    a.gives !== b.gives ||
    a.takes !== b.takes ||
    a.outputs !== b.outputs ||
    a.actor !== b.actor;
  const old = new Map(was.map((s) => [s.id, s]));
  if (!next.some((s) => s !== old.get(s.id) && wiring(s, old.get(s.id)))) return { steps: next, lost: [] };
  const lost: Lost[] = [];
  const held = next.map((s) => {
    if (s.actor.kind === "agent" || (!s.gives && !s.takes)) return s;
    const { takes } = s;
    const rest = { ...s };
    delete rest.gives;
    delete rest.takes;
    if (takes?.length)
      lost.push({ title: s.title, kinds: ["value"], values: takes.map((take) => valueWord(t, takeName(take))) });
    return rest;
  });
  const out = dropReferences(held, was, true);
  return { steps: out.steps, lost: [...lost, ...out.lost] };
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
    if (s.takes)
      copy.takes = s.takes.map((take) => {
        const at = take.from.lastIndexOf(".");
        return { ...take, from: ids.get(take.from.slice(0, at))! + take.from.slice(at) };
      });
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
