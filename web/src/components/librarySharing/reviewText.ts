import { STOCK_BRAND } from "../../app/brand";
import { ApiError } from "../../lib/api";
import { t } from "../../lib/i18n/runtime";
import { keep, said, type Said } from "../../lib/i18n/said";
import type { ReviewFile } from "../../lib/librarySharing";

/** The server's words, else `fallback` (a kept message). */
function message(e: unknown, fallback: Said): Said {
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
 *  is being applied by another process. Never success. Kept as a message, so it reads in the
 *  language active when it is shown; `product` is the brand's name. */
export function acceptRefusalSaid(e: unknown, product: string = STOCK_BRAND.name): Said {
  if (e instanceof ApiError) {
    const code = (e.record as { code?: unknown } | undefined)?.code;
    if (code === "changed") return keep("librarySharing.refusal.changed");
    if (code === "gone") return keep("librarySharing.refusal.gone");
    if (code === "not_owner") return keep("librarySharing.refusal.notOwner", { product });
    if (code === "busy" || e.status === 503)
      return keep("librarySharing.refusal.busy", {
        reason: e.message || keep("librarySharing.refusal.busyReason"),
      });
  }
  return keep("librarySharing.refusal.notWritten", {
    reason: message(e, keep("librarySharing.refusal.notApplied")),
  });
}

/** {@link acceptRefusalSaid} in the active language. */
export function acceptRefusal(e: unknown, product: string = STOCK_BRAND.name): string {
  return said(t, acceptRefusalSaid(e, product));
}

/** "+3 −1" for a file's diff. */
export function diffCounts(f: ReviewFile): { add: number; del: number } {
  const lines = f.diff ? parseDiff(f.diff) : [];
  return {
    add: lines.filter((l) => l.kind === "add").length,
    del: lines.filter((l) => l.kind === "del").length,
  };
}

/** What an accept of a proposed change that wrote nothing says (#2128 P3). Never success. Kept
 *  as a message, so it reads in the language active when it is shown. */
export function proposalRefusalSaid(e: unknown): Said {
  if (e instanceof ApiError) {
    const code = (e.record as { code?: unknown } | undefined)?.code;
    if (code === "stale") return keep("librarySharing.refusal.stale");
    if (code === "gone")
      return keep("librarySharing.refusal.notWrittenEnd", {
        reason: e.message || keep("librarySharing.refusal.noLongerWaiting"),
      });
    if (code === "refused")
      return keep("librarySharing.refusal.notWrittenEnd", {
        reason: e.message || keep("librarySharing.refusal.holdsSecret"),
      });
  }
  return keep("librarySharing.refusal.notWritten", {
    reason: message(e, keep("librarySharing.refusal.changeNotApplied")),
  });
}

/** {@link proposalRefusalSaid} in the active language. */
export function proposalRefusal(e: unknown): string {
  return said(t, proposalRefusalSaid(e));
}
