/** The Memory graph as plain data (#1441): notes, the sessions that wrote them, and two kinds of
 *  edge. Kept free of React and ReactFlow so the layout is unit-testable.
 *
 *  Only WRITE edges are drawn for sessions: BattleLab can see who left a note (its inbox), but a
 *  plain file says nothing about who read it, so a "read" edge would be invented. */
import { t } from "../../lib/i18n/runtime";
import type { MemoryNote, MemorySession, MemorySource, NoteType } from "../../types/memory";

export const TYPE_ORDER: readonly NoteType[] = ["decision", "finding", "pitfall", "reference"];
/** HQ's notebook also holds standing rules (#2729); no project notebook takes one. */
export const HQ_TYPE_ORDER: readonly NoteType[] = [...TYPE_ORDER, "rule"];
/** Each type's short tag in the active language (getters: read at use time). The keys are the
 *  stored types and are never translated. */
export const TYPE_TAG: Readonly<Record<NoteType, string>> = {
  get decision() {
    return t("memory.type.tag.decision");
  },
  get finding() {
    return t("memory.type.tag.finding");
  },
  get pitfall() {
    return t("memory.type.tag.pitfall");
  },
  get reference() {
    return t("memory.type.tag.reference");
  },
  get rule() {
    return t("memory.type.tag.rule");
  },
};

/** Who added an HQ note, in a sentence's middle ("HQ · automatic capture"). */
export function viaWord(kind: string | undefined): string {
  if (kind === "capture") return t("memory.graph.via.capture");
  if (kind === "explicit") return t("memory.graph.via.explicit");
  if (kind === "learned") return t("memory.graph.via.learned");
  return t("memory.graph.via.operator");
}

/** A type's name as a filter or editor option shows it (the value sent stays the type). */
export function typeLabel(type: NoteType): string {
  switch (type) {
    case "decision":
      return t("memory.type.name.decision");
    case "finding":
      return t("memory.type.name.finding");
    case "pitfall":
      return t("memory.type.name.pitfall");
    case "reference":
      return t("memory.type.name.reference");
    case "rule":
      return t("memory.type.name.rule");
    default:
      return type;
  }
}

export interface GraphSession {
  id: string;
  session: MemorySession;
  source?: MemorySource | null;
  notes: number;
}
export interface GraphNode {
  id: string;
  kind: "note" | "session";
  x: number;
  y: number;
  note?: MemoryNote;
  session?: GraphSession;
}
export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: "wrote" | "links";
}

const COL_W = 250;
const ROW_H = 104;
const SESSION_ROW_H = 84;

/** One node per writer: a resolved session by its key, an unresolved one per engine and launch
 *  kind (the app could not tell which session it was, so it does not pretend to). */
export function sessionId(s: MemorySession): string {
  return s.key ? `s:${s.key}` : `s:unresolved:${s.engine || "unknown"}:${s.kind}`;
}

function writerId(note: MemoryNote): string {
  return note.source ? `hq:${note.source.source}` : sessionId(note.session);
}

export function memoryGraph(notes: readonly MemoryNote[]): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const sessions = new Map<string, GraphSession>();
  for (const n of notes) {
    const id = writerId(n);
    const cur = sessions.get(id);
    if (cur) cur.notes += 1;
    else sessions.set(id, { id, session: n.session, source: n.source, notes: 1 });
  }
  const nodes: GraphNode[] = [...sessions.values()].map((session, i) => ({
    id: session.id,
    kind: "session",
    x: 0,
    y: i * SESSION_ROW_H,
    session,
  }));
  // A rules column appears only when there are rules (HQ's notebook, #2729).
  const order = notes.some(n => n.type === "rule") ? HQ_TYPE_ORDER : TYPE_ORDER;
  order.forEach((type, col) => {
    notes
      .filter(n => n.type === type)
      .forEach((note, row) => {
        nodes.push({ id: `n:${note.slug}`, kind: "note", x: (col + 1) * COL_W, y: row * ROW_H, note });
      });
  });
  const known = new Set(notes.map(n => n.slug));
  const edges: GraphEdge[] = [];
  for (const n of notes) {
    edges.push({ id: `w:${n.slug}`, source: writerId(n), target: `n:${n.slug}`, kind: "wrote" });
    for (const to of n.links) {
      if (known.has(to) && to !== n.slug) {
        edges.push({ id: `l:${n.slug}>${to}`, source: `n:${n.slug}`, target: `n:${to}`, kind: "links" });
      }
    }
  }
  return { nodes, edges };
}

/** Notes that link TO a slug — the inspector's "linked from". */
export function linkedFrom(notes: readonly MemoryNote[], slug: string): MemoryNote[] {
  return notes.filter(n => n.slug !== slug && n.links.includes(slug));
}
