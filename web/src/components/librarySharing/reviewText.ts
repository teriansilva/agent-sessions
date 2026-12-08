import { ApiError } from "../../lib/api";
import type { ReviewFile } from "../../lib/librarySharing";

function message(e: unknown, fallback: string): string {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

/** One line of a unified diff, numbered as the reader expects: the new line for an added or a
 *  kept line, the old line for a removed one. A hunk header starts the count again. */
export interface DiffLine {
  kind: "hunk" | "add" | "del" | "ctx";
  n: number | null;
  text: string;
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function parseDiff(diff: string): DiffLine[] {
  const out: DiffLine[] = [];
  let oldN = 0;
  let newN = 0;
  // The `---` / `+++` file headers come before the first hunk ONLY. Inside a hunk a removed
  // line that starts `--` or an added one that starts `++` is content, and must be shown.
  let inHunk = false;
  for (const raw of diff.split("\n")) {
    if (!inHunk && (raw.startsWith("---") || raw.startsWith("+++"))) continue;
    const hunk = HUNK.exec(raw);
    if (hunk) inHunk = true;
    if (!inHunk) continue;
    if (hunk) {
      oldN = Number(hunk[1]);
      newN = Number(hunk[2]);
      out.push({ kind: "hunk", n: null, text: raw });
    } else if (raw.startsWith("+")) out.push({ kind: "add", n: newN++, text: raw.slice(1) });
    else if (raw.startsWith("-")) out.push({ kind: "del", n: oldN++, text: raw.slice(1) });
    else if (raw.startsWith(" ")) {
      out.push({ kind: "ctx", n: newN, text: raw.slice(1) });
      oldN++;
      newN++;
    } else if (raw.startsWith("\\")) out.push({ kind: "hunk", n: null, text: raw });
  }
  return out;
}

/** What an accept that wrote nothing says: the update moved on, the share ended, or the closure
 *  is being applied by another process. Never success. */
export function acceptRefusal(e: unknown): string {
  if (e instanceof ApiError) {
    const code = (e.record as { code?: unknown } | undefined)?.code;
    if (code === "changed")
      return "Nothing was written: a shared copy changed since this update arrived (another share’s update landed). It has been checked again: review it once more.";
    if (code === "gone")
      return "Nothing was written: this update is no longer waiting (a newer one replaced it, or the share ended).";
    if (code === "not_owner")
      return "Another BattleLab process serves federation for this instance; accept it there.";
    if (code === "busy" || e.status === 503)
      return `Nothing was written: ${e.message || "a shared item is updating"}. Try again in a moment.`;
  }
  return `Nothing was written: ${message(e, "the update couldn’t be applied")}`;
}

/** "+3 −1" for a file's diff. */
export function diffCounts(f: ReviewFile): { add: number; del: number } {
  const lines = f.diff ? parseDiff(f.diff) : [];
  return {
    add: lines.filter((l) => l.kind === "add").length,
    del: lines.filter((l) => l.kind === "del").length,
  };
}

/** What an accept of a proposed change that wrote nothing says (#2128 P3). Never success. */
export function proposalRefusal(e: unknown): string {
  if (e instanceof ApiError) {
    const code = (e.record as { code?: unknown } | undefined)?.code;
    if (code === "stale")
      return "Nothing was written: your item changed since this change was made. Ask them to send it again on top of your current revision.";
    if (code === "gone") return `Nothing was written: ${e.message || "this change is no longer waiting"}.`;
    if (code === "refused") return `Nothing was written: ${e.message || "the change holds a secret"}.`;
  }
  return `Nothing was written: ${message(e, "the change couldn’t be applied")}`;
}
