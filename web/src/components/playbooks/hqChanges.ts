/** What a draft of HQ's changes on the canvas (#3047), worked out here from the two drafts and never
 *  taken from HQ's words. */
import type { Translate } from "../../lib/i18n/said";
import type { AskCanvasDraft } from "../../types/api";
import { MANIFEST, flowId, type Draft, type Files, type Flow, type Manifest, type Step } from "./playbookDraft";

export type HqMark = "new" | "changed";
export type HqMarks = Record<string, HqMark>;
export const hqMarkWord = (t: Translate, mark: HqMark) =>
  mark === "new" ? t("canvas.hq.new") : t("canvas.hq.changed");
/** `what` says which kind of thing `name` is. */
export interface HqChange {
  kind: HqMark | "removed";
  what: "start" | "step" | "flow" | "order" | "details" | "inputs" | "readme" | "file";
  name: string;
}
export interface HqChanges {
  /** By workflow path and step id. */
  marks: Record<string, HqMarks>;
  list: HqChange[];
  /** What starts it, by the canvas's own key. */
  starts?: HqMarks;
  /** HQ read other people's text before it drew this. */
  outside?: boolean;
  /** HQ drafted all of it. */
  fresh?: boolean;
}

/** Equal whatever order the keys are in: the server writes TOML in an order of its own. A missing
 *  value and an empty list say the same. */
export function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const none = (v: unknown) => v === undefined || (Array.isArray(v) && !v.length);
  if (none(a) || none(b)) return none(a) && none(b);
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && a.length !== (b as unknown[]).length) return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every((k) => sameData(x[k], y[k]));
}

const isFlow = (path: string) => path.startsWith("flows/") && path.endsWith(".toml");

/** HQ's draft as the canvas holds one: over the files of the revision the page has loaded. */
export function takeDraft(now: Draft, from: Pick<AskCanvasDraft, "files" | "documents" | "readme">): Draft {
  const others: NonNullable<Draft["others"]> = {};
  for (const path of new Set([...Object.keys(now.files), ...Object.keys(from.files)])) {
    if (path === "README.md" || path in from.documents) continue;
    if (path in from.files) {
      if (!sameData(now.files[path], from.files[path])) others[path] = from.files[path];
    } else if (!(path in now.documents) || !isFlow(path)) others[path] = null;
  }
  return {
    files: now.files,
    documents: structuredClone(from.documents),
    readme: from.readme,
    ...(Object.keys(others).length ? { others } : {}),
  };
}

const flowOf = (d: Draft, path: string) => d.documents[path] as Flow | undefined;

export function hqChanges(before: Draft, after: Draft): HqChanges {
  const marks: HqChanges["marks"] = {};
  const list: HqChange[] = [];
  const add = (kind: HqChange["kind"], what: HqChange["what"], name = "") => list.push({ kind, what, name });
  const paths = [...new Set([...Object.keys(before.documents), ...Object.keys(after.documents)])];
  for (const path of paths.filter(isFlow)) {
    const was = flowOf(before, path);
    const now = flowOf(after, path);
    if (!now) {
      add("removed", "flow", was!.title || flowId(path));
      continue;
    }
    if (!was) add("new", "flow", now.title || flowId(path));
    else if (!sameData({ ...was, steps: [] }, { ...now, steps: [] })) add("changed", "flow", now.title);
    const old = new Map<string, Step>((was?.steps ?? []).map((s) => [s.id, s]));
    const kept: string[] = [];
    for (const s of now.steps) {
      const o = old.get(s.id);
      if (o) kept.push(s.id);
      if (o && sameData(o, s)) continue;
      (marks[path] ??= {})[s.id] = o ? "changed" : "new";
      add(o ? "changed" : "new", "step", s.title);
    }
    const stays = new Set(now.steps.map((s) => s.id));
    for (const s of old.values()) if (!stays.has(s.id)) add("removed", "step", s.title);
    const order = [...old.keys()].filter((id) => stays.has(id));
    if (order.some((id, i) => id !== kept[i])) add("changed", "order", now.title);
  }
  const [mine, theirs] = [before, after].map((d) => d.documents[MANIFEST] as Manifest | undefined);
  if (!sameData(mine?.variables, theirs?.variables)) add("changed", "inputs");
  if (!sameData({ ...mine, variables: [] }, { ...theirs, variables: [] })) add("changed", "details");
  if (before.readme !== after.readme) add("changed", "readme");
  // Documents that are no workflow, and every file that is no document.
  const extra = (d: Draft): Files => ({
    ...Object.fromEntries(
      Object.entries({ ...d.files, ...d.others }).filter(
        (e): e is [string, Files[string]] => e[1] !== null && e[0] !== "README.md" && !isFlow(e[0]) && e[0] !== MANIFEST,
      ),
    ),
    ...Object.fromEntries(
      Object.entries(d.documents)
        .filter(([p]) => p !== MANIFEST && !isFlow(p))
        .map(([p, toml]) => [p, { toml }]),
    ),
  });
  const [had, has] = [extra(before), extra(after)];
  for (const path of [...new Set([...Object.keys(had), ...Object.keys(has)])].sort())
    if (!(path in has)) add("removed", "file", path);
    else if (!(path in had)) add("new", "file", path);
    else if (!sameData(had[path], has[path])) add("changed", "file", path);
  return { marks, list };
}

/** A new playbook of HQ's: there is nothing it could have changed. */
export function hqDrafted(after: Draft): HqChanges {
  const { marks, list } = hqChanges({ files: {}, documents: {}, readme: "" }, after);
  return { marks, list: list.filter((c) => c.kind === "new" && c.what !== "flow"), fresh: true };
}

/** The same playbook, whatever its TOML is spelled like. */
export const samePlaybook = (a: Draft, b: Draft) => !hqChanges(a, b).list.length;
