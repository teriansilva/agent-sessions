/** The builder's one history (#3013): the draft and where its steps lie, undone together. In
 *  memory only. The draft's raw `files` are not part of it: they belong to the loaded revision. */
import type { Positions } from "../../types/flowNodes";
import { MANIFEST, type Draft } from "./playbookDraft";

export const HISTORY_MAX = 100;

export interface Board {
  draft: Draft;
  /** By workflow path. Missing: not read yet. Empty: placed automatically. */
  layouts: Record<string, Positions>;
  /** The workflow this state's change was made in, so an undo shows what it changed. */
  path: string;
}
export interface History {
  past: Board[];
  present: Board;
  future: Board[];
  /** What the last change belongs to; the next one with the same value joins it. */
  merge: unknown;
  /** The workflow shown. Looking at another one is no change. */
  path: string;
}
export type HistoryAction =
  | { type: "commit"; draft?: Draft; layouts?: Board["layouts"]; path?: string; merge?: unknown }
  | { type: "undo" }
  | { type: "redo" }
  | { type: "view"; path: string }
  /** The next change starts a state of its own. */
  | { type: "settle" }
  /** A stored layout arrived: it was there all along, so it is no change. */
  | { type: "seed"; path: string; positions: Positions }
  /** The server's copy after a save (`keep`), or another revision (which has no past here). */
  | { type: "adopt"; draft: Draft; keep: boolean };

export const flowPaths = (draft: Draft) =>
  Object.keys(draft.documents).filter((p) => p !== MANIFEST && p.startsWith("flows/") && p.endsWith(".toml"));

const shown = (draft: Draft, ...wanted: string[]) =>
  wanted.find((p) => p in draft.documents) ?? flowPaths(draft)[0] ?? "";

/** A workflow made here has never had a layout, and says so: without an entry it would read as "not
 *  read yet", and an undo after the first save would fetch the very move it takes back. */
function made(layouts: Board["layouts"], draft: Draft, before?: Draft): Board["layouts"] {
  const added = flowPaths(draft).filter((p) => !(p in layouts) && !(before && p in before.documents));
  return added.length ? { ...layouts, ...Object.fromEntries(added.map((p) => [p, {}])) } : layouts;
}

/** `saved`: the server has this playbook, so its layouts are still to be read. */
export function startHistory(draft: Draft, saved: boolean): History {
  const path = shown(draft);
  const layouts = saved ? {} : made({}, draft);
  return { past: [], present: { draft, layouts, path }, future: [], merge: null, path };
}

export function historyReducer(h: History, a: HistoryAction): History {
  switch (a.type) {
    case "commit": {
      const path = a.path ?? h.path;
      const draft = a.draft ?? h.present.draft;
      const layouts = made(a.layouts ?? h.present.layouts, draft, h.present.draft);
      const present = { draft, layouts, path };
      const merge = a.merge ?? null;
      const joins = merge !== null && merge === h.merge;
      return {
        past: joins ? h.past : [...h.past, h.present].slice(-HISTORY_MAX),
        present,
        future: [],
        merge,
        path,
      };
    }
    case "undo":
    case "redo": {
      const back = a.type === "undo";
      const target = back ? h.past.at(-1) : h.future[0];
      if (!target) return h;
      const draft = { ...target.draft, files: h.present.draft.files };
      return {
        past: back ? h.past.slice(0, -1) : [...h.past, h.present],
        present: { ...target, draft },
        future: back ? [h.present, ...h.future] : h.future.slice(1),
        merge: null,
        path: back ? shown(draft, h.present.path, target.path) : shown(draft, target.path),
      };
    }
    case "view":
      return { ...h, path: a.path, merge: null };
    case "settle":
      return h.merge === null ? h : { ...h, merge: null };
    case "seed": {
      const put = (b: Board): Board =>
        a.path in b.layouts ? b : { ...b, layouts: { ...b.layouts, [a.path]: a.positions } };
      return { ...h, past: h.past.map(put), present: put(h.present), future: h.future.map(put) };
    }
    case "adopt": {
      const path = shown(a.draft, h.path);
      const present = { ...h.present, draft: a.draft, path };
      return a.keep
        ? { ...h, present, merge: null, path }
        : { past: [], present, future: [], merge: null, path };
    }
  }
}
