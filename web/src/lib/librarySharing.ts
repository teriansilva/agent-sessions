/** Library items shared with a paired instance (#2128): the types of
 *  `routes/federation_library.py` and the pure rules every sharing screen reads.
 *
 *  The owner shares a skill or a playbook (with the skills its roles use); the peer keeps a
 *  **mirror**, an ordinary local item under a reserved id that only the owner's updates change.
 *  Each update waits for review by default; applying them automatically is an opt-in per share,
 *  and an update that moves something a specialist pins still waits. Ending a share never deletes
 *  anything: the copy stays, marked *no longer shared*. */
import { PLAYBOOKS_PATH, SKILLS_PATH } from "./routes";

export type LibraryKind = "skill" | "playbook";
export const LIBRARY_KINDS: readonly LibraryKind[] = ["skill", "playbook"];

/** One library grant this instance gave a peer (`GET /api/federation/library/grants`). */
export interface LibraryGrant {
  grant_id: string;
  kind: LibraryKind | (string & {});
  id: string;
  peer_id: string;
  level: string;
  /** `null`: no expiry (the default). */
  expires_at: number | null;
  revision: number;
  state: string;
  created_at: number;
  ended_at: number | null;
  end_reason: string | null;
  /** The item's title as this instance shows it. */
  title: string;
  /** How many items go along with it (a playbook's role skills). */
  along?: number;
}

/** `GET /api/federation/library/preview`: what a share would send, after the scan. */
export interface LibraryPreview {
  kind: LibraryKind;
  id: string;
  title: string;
  items: { kind: string; id: string; title: string }[];
}

/** One item a peer shares with this instance (`GET /api/federation/library/shared`). */
export interface SharedItem {
  peer_id: string;
  peer_name: string;
  grant_id: string;
  kind: LibraryKind | (string & {});
  owner_item_id: string;
  title: string;
  level: string;
  /** The mirror's local id; `null` until the first update is accepted. */
  local_id: string | null;
  state: "shared" | "detached" | (string & {});
  /** Why a detached share ended: the owner revoked it, the pairing ended, or the operator
   *  stopped syncing. */
  end_reason: "ended" | "peer_revoked" | "stopped" | null | (string & {});
  apply_mode: "review" | "auto" | (string & {});
  in_sync: boolean;
  rejected?: boolean;
  update: { content: string; digest: string; size: number; staged_at: number } | null;
  /** `null` in a process that does not serve federation: it can't know. */
  owner_online?: boolean | null;
  /** When this process last read the owner's whole list (epoch seconds), if it has. */
  checked_at?: number | null;
}

/** A local item a peer keeps in sync right now (a shared item or a skill that came with one). */
export interface MirroredItem {
  peer_id: string;
  peer_name: string;
  kind: LibraryKind | (string & {});
  local_id: string;
  owner_item_id: string;
}

export interface SharedList {
  shared: SharedItem[];
  mirrored: MirroredItem[];
  /** Whether THIS process serves federation: only it can accept an update. */
  owner?: boolean;
}

export interface ReviewFile {
  path: string;
  change: "added" | "removed" | "changed" | (string & {});
  diff?: string;
  cut?: boolean;
  binary?: boolean;
}

export interface ReviewItem {
  kind: LibraryKind | (string & {});
  owner_id: string;
  local_id: string;
  title: string;
  change: "new" | "changed" | "unchanged" | (string & {});
  files: ReviewFile[];
}

export interface PinnedDependent {
  kind: string;
  id: string;
  title: string;
  version?: number | null;
  skills?: string[];
  in_share?: boolean;
}

/** `GET …/shared/{peer}/{grant}/update`: the waiting update, to review. */
export interface LibraryUpdate {
  peer_id: string;
  grant_id: string;
  content: string;
  digest: string;
  size: number;
  staged_at: number;
  items: ReviewItem[];
  pinned: PinnedDependent[];
}

// ---- ids ---------------------------------------------------------------------------------------

/** The reserved shape of a mirror's id (`federation/library_ids.py`). */
const MIRROR_SHAPE = /^peer-[a-z2-7]{8}-/;
export const isMirrorShape = (id: string): boolean => MIRROR_SHAPE.test(id);

/** The id a local copy of a mirror starts from: the owner's id, never the reserved shape (a
 *  local item can't be created in it). `library_ids.local_base`, the same rule. */
export function localBase(id: string): string {
  if (!isMirrorShape(id)) return id;
  return id.slice("peer-".length + 8 + 1) || "shared";
}

/** `kind:local_id` → the mirror record, for the screens that mark a synced copy read-only. */
export function mirrorIndex(mirrored: readonly MirroredItem[] | undefined): Map<string, MirroredItem> {
  return new Map((mirrored ?? []).map((m) => [`${m.kind}:${m.local_id}`, m]));
}

// ---- the receiving side's state words ----------------------------------------------------------

/** What one shared item's card and row say. Status colour means state only (docs/design.md):
 *  green for in sync, amber for an update waiting, grey for an owner offline; a detached copy
 *  has no light at all (an origin, not a status). */
export type SharedStateKind = "first" | "waiting" | "offline" | "in_sync" | "turned_down" | "checking" | "detached";

export interface SharedState {
  kind: SharedStateKind;
  /** The LED tone, or `null` for a detached copy (it carries a stamp instead). */
  led: "up" | "att" | "idle" | null;
  word: string;
}

export function sharedState(item: SharedItem): SharedState {
  if (item.state !== "shared") return { kind: "detached", led: null, word: "No longer shared" };
  if (item.update) {
    return item.local_id
      ? { kind: "waiting", led: "att", word: "Update waiting" }
      : { kind: "first", led: "att", word: "Waiting for your review" };
  }
  if (item.owner_online === false) return { kind: "offline", led: "idle", word: "Owner offline" };
  if (item.in_sync) return { kind: "in_sync", led: "up", word: "In sync" };
  if (item.rejected) return { kind: "turned_down", led: "idle", word: "Update turned down" };
  return { kind: "checking", led: "idle", word: "Getting the latest" };
}

/** The sentence under a detached copy: who ended it, and that the copy is the operator's now. */
export function detachedLine(item: SharedItem): string {
  const who = item.peer_name;
  if (item.end_reason === "stopped") return `You stopped syncing it. This is your own copy now.`;
  if (item.end_reason === "peer_revoked")
    return `The pairing with ${who} ended. This is your own copy now; nothing changes it from outside.`;
  return `${who} stopped sharing it. This is your own copy now; nothing changes it from outside.`;
}

export const applyModeWord = (mode: string): string =>
  mode === "auto" ? "updates: Automatic" : "updates: Reviewed";

export const kindLabel = (kind: string): string =>
  kind === "playbook" ? "Playbook" : kind === "skill" ? "Skill" : kind;

/** "+ 2 skills" for what goes along with a shared playbook; "" when nothing does. */
export function alongText(n: number | undefined): string {
  if (!n) return "";
  return `+ ${n} ${n === 1 ? "skill" : "skills"}`;
}

/** The local item's page: a mirror is an ordinary item in its section. */
export function itemPath(kind: string, id: string): string {
  return `${kind === "playbook" ? PLAYBOOKS_PATH : SKILLS_PATH}/${encodeURIComponent(id)}`;
}

/** The *Shared with me* view of one Library section (a view of the section, like the gallery). */
export const SHARED_VIEW = "shared";
export function sharedViewPath(kind: LibraryKind): string {
  return `${kind === "playbook" ? PLAYBOOKS_PATH : SKILLS_PATH}?view=${SHARED_VIEW}`;
}

// ---- the owner's share dialog ------------------------------------------------------------------

/** The headline Goal 5 states, and its limit, in the dialog's own words (#2128 Secrets). */
export const SECRETS_HEADLINE = "Known secret values never travel.";
export const secretsBody = (n: number): string =>
  `Before anything leaves, every file, title and description of ${n === 1 ? "this item" : `these ${n} items`} is checked for your stored secrets and for keys, tokens and passwords. A match stops the share and names the field, never the value.`;
export const SECRETS_LIMIT =
  "Secret variables go as definitions only, and playbook-secrets files are never shared. A secret this instance has never been told about, in a format it doesn't recognise, is not caught: read the text before you share it.";

/** The access tiles. `edit` is drawn and stated as not available yet (#2128 P3). */
export const ACCESS_TILES = {
  use: {
    name: "Use",
    desc: "A live copy that follows your changes. They can run it, not change it.",
  },
  edit: {
    name: "Edit",
    desc: "They could also send you changes to review. Not available yet.",
  },
} as const;

/** Expiry choices: Never is the default (a sync that silently stops is what this replaces). */
export const LIBRARY_EXPIRIES: readonly { label: string; seconds: number | null }[] = [
  { label: "Never", seconds: null },
  { label: "7 days", seconds: 7 * 86400 },
  { label: "30 days", seconds: 30 * 86400 },
  { label: "90 days", seconds: 90 * 86400 },
];

export const whatTheyGet = (peer: string, self: string): string =>
  `a read-only copy marked “shared by ${self}”. ${peer} decides how your updates land there: each one reviewed with a diff (the default) or applied automatically. Nothing reaches their agents before it lands.`;
