import type {
  GitEntry,
  GitLogCommit,
  GitPushTarget,
  GitStatus,
  GitWriteResult,
} from "../../types/api";
import { t } from "../../lib/i18n/runtime";
import { keep, said, type Said } from "../../lib/i18n/said";

/** What the write side of the GIT tab may do right now, given a status (#806).
 *
 *  Pure, and in its own module for the same reason `gitModes.ts` is: it can be unit-tested without
 *  a DOM, and `GitTab.tsx` keeps exporting only a component (mixing the two breaks fast refresh).
 *
 *  **These are not the enforcement.** Every rule here is also checked server-side in `gitwrite.py`,
 *  which re-reads the repository inside the call — this module exists so a control can be disabled
 *  *with the reason written on it* instead of inviting a click that comes back 409. When the two
 *  disagree, the server wins and the panel renders what it said.
 */
export interface GitOps {
  /** A refusal reason is present iff the matching `can*` is false, and it is user-facing prose. */
  canFetch: boolean;
  fetchReason: string | null;
  canPull: boolean;
  pullReason: string | null;
  canSwitch: boolean;
  switchReason: string | null;
  canCommit: boolean;
  commitReason: string | null;
  canPush: boolean;
  pushReason: string | null;
  stagedCount: number;
  dirtyCount: number;
  conflictCount: number;
}

// Functions, not constants: each reads the language active when the reason is shown (#2614).
const NO_REPO = () => t("git.ops.noRepo");
/** One sentence, used by every operation a conflict blocks — they are all blocked for one reason
 *  and phrasing it four ways would suggest four different problems. */
const CONFLICTS = () => t("git.ops.conflicts");
const DETACHED_COMMIT = () => t("git.ops.detachedCommit");
const TRUNCATED_COMMIT = () => t("git.ops.truncatedCommit");

export function gitOps(
  status: GitStatus | null,
  push: GitPushTarget | null,
): GitOps {
  if (!status || !status.repo) {
    const noRepo = NO_REPO();
    return {
      canFetch: false,
      fetchReason: noRepo,
      canPull: false,
      pullReason: noRepo,
      canSwitch: false,
      switchReason: noRepo,
      canCommit: false,
      commitReason: noRepo,
      canPush: false,
      pushReason: noRepo,
      stagedCount: 0,
      dirtyCount: 0,
      conflictCount: 0,
    };
  }
  const conflictCount = status.entries.filter(
    (e) => e.kind === "unmerged",
  ).length;
  const stagedCount = status.entries.filter((e) => e.kind === "staged").length;
  // Every entry, not just the tracked ones: `git switch` carries an untracked file across too,
  // and the server counts the same set, so the number the refusal names matches what it checked.
  const dirtyCount = status.entries.length;

  // A repo with no remotes has nothing to fetch. `candidates` is empty ONLY when the preflight
  // has actually answered — while it is still null we allow the click and let the server speak,
  // rather than disabling a control on the strength of not having asked yet.
  const noRemotes = push !== null && push.candidates.length === 0;

  const pullReason = conflictCount
    ? CONFLICTS()
    : !status.branch
      ? t("git.ops.detachedPull")
      : !status.upstream
        ? t("git.ops.noUpstream", { branch: status.branch })
        : null;

  // `git commit` commits the INDEX, and past the entry cap this list is only part of it — so a
  // commit would include files the panel never showed. The server refuses it too; disabling here
  // is what stops the control advertising a count it cannot honour.
  const commitReason =
    commitBlocker(status, conflictCount) ?? (stagedCount === 0 ? t("git.ops.nothingStaged") : null);

  return {
    canFetch: !noRemotes,
    fetchReason: noRemotes ? t("git.ops.noRemotes") : null,
    canPull: !pullReason,
    pullReason,
    canSwitch: dirtyCount === 0,
    switchReason: dirtyCount
      ? t("git.ops.switchDirty", { count: dirtyCount, n: String(dirtyCount) })
      : null,
    canCommit: !commitReason,
    commitReason,
    // The push target is resolved by the SERVER, and PUSH stays disabled until it has answered.
    // Enabling it while `push` is still null let a click fire `gitPush` with no destination ever
    // shown — the exact inverse of the "the resolved target is rendered before the operator
    // commits to it" contract (found in review). A pending preflight is not a refusal, so it
    // carries no reason; the control simply is not ready yet.
    canPush: push ? push.ok : false,
    pushReason: push
      ? push.ok
        ? null
        : push.reason
      : t("git.ops.pushPending"),
    stagedCount,
    dirtyCount,
    conflictCount,
  };
}

/** The refusals every commit mode shares — conflicts, a detached HEAD, a truncated listing. */
function commitBlocker(status: GitStatus, conflictCount: number): string | null {
  if (conflictCount) return CONFLICTS();
  if (!status.branch) return DETACHED_COMMIT();
  if (status.truncated) return TRUNCATED_COMMIT();
  return null;
}

/** What a commit is made OF (#950). */
export type CommitMode = "staged" | "selected" | "all";

export interface CommitPlan {
  /** The paths a SELECTED / ALL commit sends. Empty for STAGED, which commits the index as is. */
  paths: string[];
  /** The number the control shows for this mode. */
  count: number;
  /** Present iff this mode cannot commit right now, as user-facing prose. */
  reason: string | null;
}

/** The paths each commit mode would send, and why a mode cannot commit.
 *
 *  * **STAGED** is today's commit: the index as it stands.
 *  * **SELECTED** is exactly the ticked paths, committed as they are now — the rest of the index is
 *    left alone. Selection is per PATH, not per row: what commits is the path's current worktree
 *    content. A path whose staged version is neither the last commit's nor the file as it is now
 *    is refused by the server (stage it first) — a failed settlement from there could not be
 *    recognised afterwards (review 4829).
 *  * **ALL** is every staged and changed path. An untracked file joins only when it is ticked, so
 *    a stray build artefact is never committed because nobody unticked it.
 */
export function commitPlan(
  status: GitStatus | null,
  mode: CommitMode,
  selected: ReadonlySet<string>,
): CommitPlan {
  if (!status || !status.repo) return { paths: [], count: 0, reason: NO_REPO() };
  const entries = status.entries;
  const conflictCount = entries.filter((e) => e.kind === "unmerged").length;
  const blocker = commitBlocker(status, conflictCount);
  const unique = (list: GitEntry[]) => [...new Set(list.map((e) => e.path))];
  const names = (list: GitEntry[]) => [...new Set(list.flatMap(namesOf))];
  // A name that is not UTF-8 is shown lossily and refused by the server as a write target
  // (review 4833), so no commit mode may send it.
  const writable = (list: GitEntry[]) => list.filter((e) => !e.undecodable);

  if (mode === "staged") {
    const count = entries.filter((e) => e.kind === "staged").length;
    return { paths: [], count, reason: blocker ?? (count === 0 ? t("git.ops.nothingStaged") : null) };
  }
  if (mode === "selected") {
    const rows = writable(entries.filter((e) => e.kind !== "unmerged" && selected.has(e.path)));
    const count = unique(rows).length;
    return {
      paths: names(rows),
      count,
      reason: blocker ?? (count === 0 ? t("git.ops.tickFiles") : null),
    };
  }
  const all = entries.filter(
    (e) =>
      e.kind === "staged" ||
      e.kind === "changed" ||
      (e.kind === "untracked" && selected.has(e.path)),
  );
  const rows = writable(all);
  const count = unique(rows).length;
  // ALL means every change: quietly leaving an unnameable one out would not be ALL.
  const unnameable = all.length - rows.length;
  return {
    paths: names(rows),
    count,
    reason:
      blocker ??
      (unnameable > 0
        ? t("git.ops.undecodable", { count: unnameable, n: String(unnameable) })
        : count === 0
          ? t("git.ops.nothingChanged")
          : null),
  };
}

/** The names a row commits. A staged RENAME is two paths to git — the new name and the old one's
 *  deletion — so it sends both (review 4829: sending only the new name committed a copy, and left
 *  the old name's deletion staged). It stays ONE file in every count, because to the operator it
 *  is one row. A copy (`C`) leaves its source alone, so it sends only its own name. */
function namesOf(e: GitEntry): string[] {
  return e.kind === "staged" && e.index === "R" && e.orig_path ? [e.path, e.orig_path] : [e.path];
}

/** The fingerprint each named path is bound to, as the panel last rendered it: a row's own name,
 *  and — for a staged rename — its old name too, bound to the SAME row, so the server can refuse
 *  either side having moved. A name no row carries gets no fingerprint. */
export function fingerprintsFor(
  entries: readonly GitEntry[],
  paths: readonly string[],
): Record<string, string> {
  const want = new Set(paths);
  const out: Record<string, string> = {};
  for (const e of entries) {
    if (!e.fp) continue;
    for (const name of namesOf(e)) if (want.has(name)) out[name] = e.fp;
  }
  return out;
}

/** Whether the index still holds the last commit's parent for some paths (#950).
 *
 *  THREE states, not two: `unsettled: null` is the server saying it could NOT check (a read or an
 *  output budget failed). Folding that into "none" let a STAGED commit go straight through when an
 *  unfinished commit might be sitting in the index (review 4829), so it stays its own state and the
 *  panel asks. With no commit on the branch there is no last commit to be pending on. */
export type PendingState =
  | { kind: "none" }
  | { kind: "pending"; paths: string[] }
  | { kind: "unknown" };

export function pendingState(status: GitStatus | null): PendingState {
  if (!status?.head) return { kind: "none" };
  if (status.unsettled === null) return { kind: "unknown" };
  const paths = status.unsettled ?? [];
  return paths.length > 0 ? { kind: "pending", paths } : { kind: "none" };
}

/** Whether files the last commit changed still hold its PARENT's version on disk (#950 2b) — the
 *  worktree half of `pendingState`, with the same three states for the same reason:
 *  `unsettled_worktree: null` is the server saying it could NOT check (more files, or larger ones,
 *  than it hashes on a status read, or a failed read). Folding that into "none" would claim nothing
 *  is behind when the panel simply does not know. */
export function worktreePendingState(status: GitStatus | null): PendingState {
  if (!status?.head) return { kind: "none" };
  if (status.unsettled_worktree === null) return { kind: "unknown" };
  const paths = status.unsettled_worktree ?? [];
  return paths.length > 0 ? { kind: "pending", paths } : { kind: "none" };
}

/** Which row-level actions apply to one entry.
 *
 *  Absent, never disabled-and-inert: a staged row cannot be staged again, and — the one that
 *  matters — an **untracked file cannot be discarded**, because `git restore` recovers from the
 *  index or HEAD and an untracked file is in neither. Offering "discard" there would be an
 *  unrecoverable delete wearing the same glyph, so the control is not drawn at all. The server
 *  refuses it too (`gitwrite.git_discard`); this is what stops the operator ever reaching for it.
 *
 *  **REVERT** (#950) is the staged row's counterpart to discard: the file goes back to the last
 *  commit, index and worktree together. A path the last commit does not carry is refused by the
 *  server (reverting a newly added file would delete it) rather than guessed at here.
 */
export function rowActionsFor(e: GitEntry): {
  stage: boolean;
  unstage: boolean;
  discard: boolean;
  revert: boolean;
} {
  // Its name is shown lossily and the server refuses it as a target (review 4833).
  if (e.undecodable) return { stage: false, unstage: false, discard: false, revert: false };
  if (e.kind === "staged") return { stage: false, unstage: true, discard: false, revert: true };
  if (e.kind === "untracked")
    return { stage: true, unstage: false, discard: false, revert: false };
  if (e.kind === "unmerged")
    return { stage: false, unstage: false, discard: false, revert: false };
  return { stage: true, unstage: false, discard: true, revert: false };
}

/** Why REVERT on a recent commit cannot run right now, or null when it can (#950).
 *
 *  Same rule as the rest of this module: the server re-checks every one of these inside its lock,
 *  and this exists so the control is disabled with the reason WRITTEN on it rather than inviting a
 *  click that comes back 409. The clean-tree rule is `switch`'s, for the same reason — a revert
 *  landing on uncommitted work would mix the two with no way to tell them apart afterwards.
 */
export function revertReason(status: GitStatus | null, commit: GitLogCommit): string | null {
  if (!status || !status.repo) return NO_REPO();
  if (status.entries.some((e) => e.kind === "unmerged")) return CONFLICTS();
  if (!status.branch) return t("git.ops.detachedRevert");
  const n = status.entries.length;
  if (status.truncated) return t("git.ops.revertDirtyListed");
  if (n > 0) return t("git.ops.revertDirty", { count: n, n: String(n) });
  if (commit.parents > 1) return t("git.ops.revertMerge");
  if (commit.parents === 0) return t("git.ops.revertFirst");
  return null;
}

/** What a REVERT of a recent commit reports, before the recovery ids (#950 2b). The commit exists
 *  whatever else happened, so it leads. Then the index half — an index write that LANDED but could
 *  not be confirmed on disk (review 4833) is neither "not updated" nor a plain success, and says
 *  so — and then incomplete restoration. A failed replacement may already have displaced a file,
 *  with its bytes reachable only through the recovery ids, so never claim it was left untouched. */
export function revertCommitSummary(short: string, r: GitWriteResult): string {
  return revertCommitParts(short, r)
    .map((m) => said(t, m))
    .join(" ");
}

/** {@link revertCommitSummary}'s sentences, kept as messages so a notice holding them reads in
 *  the language active when it is shown (#2614). Joined with one space, they are the summary. */
export function revertCommitParts(short: string, r: GitWriteResult): Said[] {
  const out: Said[] = [
    r.commit != null
      ? keep("git.revertCommit.made", { short, commit: r.commit })
      : keep("git.revertCommit.madeNoId", { short }),
  ];
  const indexLeft = r.index_left ?? [];
  if (r.index_durable === false) {
    out.push(indexUnconfirmed(r.index_reason));
    if (indexLeft.length) out.push(keep("git.revertCommit.notUpdated", { paths: indexLeft.join(", ") }));
  } else if (r.index === "pending") {
    out.push(
      r.index_reason
        ? keep("git.revertCommit.indexPendingReason", { paths: indexLeft.join(", "), reason: r.index_reason })
        : keep("git.revertCommit.indexPending", { paths: indexLeft.join(", ") }),
    );
  }
  if (r.worktree === "pending") {
    const left = r.worktree_left ?? [];
    const paths = left.length ? left.join(", ") : keep("git.revertCommit.someFiles");
    out.push(
      r.worktree_reason
        ? keep("git.revertCommit.incompleteReason", { paths, reason: r.worktree_reason })
        : keep("git.revertCommit.incomplete", { paths }),
    );
    out.push(keep("git.revertCommit.inspect"));
  }
  return out;
}

/** "The index was updated, but writing it to disk could not be confirmed …" — one sentence, used
 *  by every write that touches the index. */
export function indexUnconfirmed(reason: string | null | undefined): Said {
  return reason ? keep("git.notice.indexUnconfirmedReason", { reason }) : keep("git.notice.indexUnconfirmed");
}
