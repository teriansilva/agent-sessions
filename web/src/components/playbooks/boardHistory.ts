/** The builder's one history (#3013): the draft, where its steps lie and what changed about its
 *  starts (#3033), undone together. In memory only. The draft's raw `files` are not part of it: they belong to the loaded revision. */
import type { Positions } from "../../types/flowNodes";
import type { StartEdits } from "../flow/startEdits";
import type { HqChanges } from "./hqChanges";
import { MANIFEST, type Draft } from "./playbookDraft";

export const HISTORY_MAX = 100;

export interface Board {
  draft: Draft;
  /** By workflow path. Missing: not read yet. Empty: placed automatically. */
  layouts: Record<string, Positions>;
  starts: StartEdits;
  /** The workflow this state's change was made in, so an undo shows what it changed. */
  path: string;
  /** What HQ changed here (#3047), until it is kept, undone or saved. */
  hq?: HqChanges;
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
  | { type: "commit"; draft?: Draft; layouts?: Board["layouts"]; starts?: StartEdits; path?: string; merge?: unknown; hq?: HqChanges }
  /** Something the last change brought with it, such as a team that was read after it. */
  | { type: "amend"; starts: StartEdits }
  | { type: "undo" }
  | { type: "redo" }
  /** HQ's change stays and is no longer marked, here or after an undo. */
  | { type: "keepHq" }
  /** Back to before HQ's change, with everything done since. Redo brings it all again. */
  | { type: "undoHq" }
  | { type: "view"; path: string }
  /** The next change starts a state of its own. */
  | { type: "settle" }
  /** A stored layout arrived: it was there all along, so it is no change. */
  | { type: "seed"; path: string; positions: Positions }
  /** The server's copy after a save (`keep`), or another revision (which has no past here).
   *  `starts`: what is left to save of them. A save that wrote starts begins a new history: an
   *  earlier state has no words for what they were before. */
  | { type: "adopt"; draft: Draft; keep: boolean; starts?: StartEdits }
  /** Saved meanwhile, while the draft went on: it now lies over what was saved. */
  | { type: "rebase"; files: Draft["files"] };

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

/** Not marked any more. */
function plain(b: Board): Board {
  return b.hq ? { ...b, hq: undefined } : b;
}
const plainAll = (h: History): History => ({
  ...h,
  past: h.past.map(plain),
  present: plain(h.present),
  future: h.future.map(plain),
});

/** `saved`: the server has this playbook, so its layouts are still to be read. */
export function startHistory(draft: Draft, saved: boolean): History {
  const path = shown(draft);
  const layouts = saved ? {} : made({}, draft);
  return { past: [], present: { draft, layouts, starts: {}, path }, future: [], merge: null, path };
}

export function historyReducer(h: History, a: HistoryAction): History {
  switch (a.type) {
    case "commit": {
      const path = a.path ?? h.path;
      const draft = a.draft ?? h.present.draft;
      const layouts = made(a.layouts ?? h.present.layouts, draft, h.present.draft);
      const present = { draft, layouts, starts: a.starts ?? h.present.starts, path, hq: a.hq ?? h.present.hq };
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
    case "keepHq":
      return plainAll(h);
    case "undoHq": {
      const { hq } = h.present;
      if (!hq) return h;
      let back = h;
      do back = historyReducer(back, { type: "undo" });
      while (back.past.length && back.present.hq === hq);
      return back;
    }
    case "amend":
      return { ...h, present: { ...h.present, starts: a.starts } };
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
      const was = plainAll(h);
      const present = { ...was.present, draft: a.draft, starts: a.starts ?? h.present.starts, path };
      // An earlier state has no words for a file's old text either.
      return a.keep && !a.starts && !h.present.draft.others
        ? { ...was, present, merge: null, path }
        : { past: [], present, future: [], merge: null, path };
    }
    case "rebase": {
      const was = plainAll(h);
      const present = { ...was.present, draft: { ...h.present.draft, files: a.files } };
      return h.present.draft.others
        ? { ...was, past: [], present, future: [], merge: null }
        : { ...was, present, merge: null };
    }
  }
}
