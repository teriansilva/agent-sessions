/** Where a flow's nodes go (#2981 P1a). Read from ids and arrows only, never from a state, so a
 *  refresh that changes states moves nothing. Columns are levels (the playbook editor's own
 *  `stepLevels`); each objective gets a box, and two boxes that share a column are stacked. */
import { stepLevels } from "../playbooks/playbookGraph";
import type { FlowPicture } from "./flowProjection";

export const NODE = { width: 240, height: 152 };
const COLUMN = 296;
const ROW = 176;
const PAD = 16;
const HEAD = 48;
/** Room above the nodes for the arrow that goes back. */
const LOOP = 72;
const GAP = 32;

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface FlowLayout {
  nodes: Map<string, { x: number; y: number }>;
  groups: Map<string, Box>;
}

/** Everything the layout depends on, and nothing else. */
export function layoutKey(p: FlowPicture): string {
  return JSON.stringify([
    p.nodes.map((n) => n.id),
    p.edges.map((e) => [e.from, e.to, e.kind]),
    p.groups.map((g) => [g.id, g.members]),
  ]);
}

export function layoutFlow(p: FlowPicture): FlowLayout {
  const after = new Map<string, string[]>(p.nodes.map((n) => [n.id, []]));
  for (const e of p.edges) if (e.kind === "order") after.get(e.to)?.push(e.from);
  const { levels } = stepLevels(p.nodes.map((n) => ({ id: n.id, after: after.get(n.id) })));
  const nodes: FlowLayout["nodes"] = new Map();
  const groups: FlowLayout["groups"] = new Map();
  const loops = new Set(p.edges.filter((e) => e.kind === "rework").flatMap((e) => [e.from, e.to]));

  const blocks = p.groups.map((g) => {
    const columns = new Map<number, string[]>();
    for (const id of g.members) {
      const level = levels.get(id)!;
      columns.set(level, [...(columns.get(level) ?? []), id]);
    }
    const at = [...columns.keys()];
    const rows = Math.max(...[...columns.values()].map((c) => c.length));
    const head = HEAD + (g.members.some((id) => loops.has(id)) ? LOOP : 0);
    const inner = (rows - 1) * ROW + NODE.height;
    return { id: g.id, columns, from: Math.min(...at), to: Math.max(...at), rows, head, inner, height: head + inner + PAD };
  });
  // First free band: boxes that share no column sit side by side.
  const bands: (typeof blocks)[] = [];
  for (const b of blocks) {
    const free = bands.find((band) => band.every((o) => o.to < b.from || o.from > b.to));
    if (free) free.push(b);
    else bands.push([b]);
  }
  let y = 0;
  for (const band of bands) {
    // One centre line per band, so a chain of objectives reads as one line.
    const centre = y + Math.max(...band.map((b) => b.head + b.inner / 2));
    let bottom = y;
    for (const b of band) {
      const top = centre - b.inner / 2 - b.head;
      groups.set(b.id, {
        x: b.from * COLUMN - PAD,
        y: top,
        width: (b.to - b.from) * COLUMN + NODE.width + 2 * PAD,
        height: b.height,
      });
      for (const [level, ids] of b.columns) {
        const first = centre - ((ids.length - 1) * ROW + NODE.height) / 2;
        ids.forEach((id, i) => nodes.set(id, { x: level * COLUMN, y: first + i * ROW }));
      }
      bottom = Math.max(bottom, top + b.height);
    }
    y = bottom + GAP;
  }
  // The start, the action and the mission lead into the first band, on its centre line.
  const first = blocks.length ? nodes.get(p.groups[0].members[0])! : { y: 0 };
  for (const n of p.nodes) if (!nodes.has(n.id)) nodes.set(n.id, { x: levels.get(n.id)! * COLUMN, y: first.y });
  return { nodes, groups };
}
