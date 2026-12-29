/** Library items shared with a paired instance (#2128): the types of
 *  `routes/federation_library.py` and the pure rules every sharing screen reads.
 *
 *  The owner shares a skill, a playbook (with the skills its roles use), a specialist (with
 *  every skill it pins, #2128 P4: shared to use only, and what it runs on is chosen on the
 *  receiving side), a template (with the variables its fields use) or a variable (#2128 P4b: to
 *  use only; a secret goes as its definition, and the receiver sets its own value); the peer
 *  keeps a **mirror**, an ordinary local item under a reserved id that only the owner's updates
 *  change.
 *  Each update waits for review by default; applying them automatically is an opt-in per share,
 *  and an update that moves something a specialist pins still waits. Ending a share never deletes
 *  anything: the copy stays, marked *no longer shared*. */
import type { ShareChoice, SharePreviewSpecialist } from "../types/share";
import { t } from "./i18n/runtime";
import { PLAYBOOKS_PATH, SKILLS_PATH, SPECIALISTS_PATH, TEMPLATES_PATH, VARIABLES_PATH } from "./routes";

export type LibraryKind = "skill" | "playbook" | "specialist" | "template" | "variable";
export const LIBRARY_KINDS: readonly LibraryKind[] = ["skill", "playbook", "specialist", "template", "variable"];
/** The kinds a peer may be given Edit of (`library.EDIT_KINDS`): the others are shared to use. */
export const EDIT_KINDS: readonly string[] = ["skill", "playbook"];
export const canEdit = (kind: string): boolean => EDIT_KINDS.includes(kind);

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
  /** Under `edit`: whether the peer's proposed changes wait for review or apply on arrival. */
  apply_mode?: "review" | "auto" | (string & {});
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
  /** The last change this instance proposed to it (`edit` shares, #2128 P3). */
  proposal?: OutboxProposal | null;
}

// ---- proposed changes (`edit`, #2128 P3) -------------------------------------------------------

export type ProposalState =
  | "sending"
  | "pending"
  | "applying"
  | "applied"
  | "stale"
  | "rejected"
  | "withdrawn"
  | "refused";

/** A change this instance proposed to a peer's item, as its outbox records it. */
export interface OutboxProposal {
  operation_id: string;
  state: ProposalState | (string & {});
  detail: string | null;
  created_at: number;
  updated_at: number;
}

/** `GET …/shared/{peer}/{grant}/files`: an `edit` share's files, as the proposer edits them. */
export interface EditableFiles {
  peer_id: string;
  grant_id: string;
  kind: LibraryKind | (string & {});
  local_id: string;
  title: string;
  base_revision: string;
  /** `text: null` is a binary file: kept as it is, not editable here. */
  files: { path: string; text: string | null }[];
}

/** A change a peer proposed to one of this instance's items (`GET /api/federation/library/proposals`). */
export interface Proposal {
  peer_id: string;
  peer_name: string;
  operation_id: string;
  grant_id: string;
  kind: LibraryKind | (string & {});
  id: string;
  title: string;
  state: ProposalState | (string & {});
  detail: string | null;
  received_at: number;
  decided_at: number | null;
  base_revision: string;
  current_revision: string | null;
  /** The item moved since they wrote it: Accept would refuse. */
  stale: boolean;
}

/** `GET /api/federation/library/proposals/{peer}/{op}`: one proposal to review. */
export interface ProposalReviewData extends Proposal {
  files: ReviewFile[];
  /** This instance's own re-scan of the proposed files (`null` once decided). */
  scan: { ok: true } | { ok: false; code: string; detail: string } | null;
  /** Who this item is shared with: an accepted change reaches each of them. */
  shared_with: string[];
}

/** A short revision label: the first 7 hex digits. */
export const shortRev = (rev: string | null | undefined): string => (rev ? rev.slice(0, 7) : "—");

/** What the proposer's card and row say about its last proposed change. */
export function proposalWord(p: OutboxProposal | null | undefined, owner: string): string | null {
  if (!p) return null;
  switch (p.state) {
    case "sending":
      return t("librarySharing.data.proposal.sending", { owner });
    case "pending":
      return t("librarySharing.data.proposal.pending", { owner });
    case "applied":
      return t("librarySharing.data.proposal.applied", { owner });
    case "stale":
      return t("librarySharing.data.proposal.stale", { owner });
    case "rejected":
      return t("librarySharing.data.proposal.rejected", { owner });
    case "withdrawn":
      return t("librarySharing.data.proposal.withdrawn");
    case "refused":
      return p.detail
        ? t("librarySharing.data.proposal.refusedWhy", { owner, detail: p.detail })
        : t("librarySharing.data.proposal.refused", { owner });
    default:
      return null;
  }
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

/** What a shared specialist runs on HERE (#2128 P4), as a file import settles it (#1714 P2):
 *  `kept` is the choice this instance already made (kept across updates), `settled` what the
 *  update would run it on, `null` with `settle_reason` when the operator must choose. */
export interface SharedSpecialistView extends SharePreviewSpecialist {
  kept: ShareChoice | null;
}

/** A shared variable in an update (#2128 P4b). */
export interface SharedVariableView {
  kind: "text" | "secret" | "secret_file" | (string & {});
  /** A secret arrives as its definition: the value is this instance's own to set. */
  arrives_empty: boolean;
  /** What the definition promises its users changes (anything but its label and help). */
  contract_changed: boolean;
  /** Accepting clears the value this instance set for it (a contract change of a secret). */
  clears_value: boolean;
}

export interface ReviewItem {
  kind: LibraryKind | (string & {});
  owner_id: string;
  local_id: string;
  title: string;
  change: "new" | "changed" | "unchanged" | (string & {});
  files: ReviewFile[];
  /** A specialist's (#2128 P4): what runs it here. */
  specialist?: SharedSpecialistView | null;
  /** A variable's (#2128 P4b). */
  variable?: SharedVariableView | null;
}

/** Something here that uses a shared variable whose contract an update changes (#2128 P4b):
 *  Accept waits until that use is gone. */
export interface VariableUse {
  kind: "template" | "project" | (string & {});
  id: string;
  title: string;
  variable: string;
}

/** The specialist of an update that waits for the operator's choice of what runs it, if any. */
export function needsSettle(update: { items: ReviewItem[] } | null | undefined): ReviewItem | null {
  return update?.items.find((i) => i.specialist && !i.specialist.settled) ?? null;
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
  /** #2128 P4b: what here uses a variable whose contract this update changes. */
  in_use?: VariableUse[];
  /** #2128 P4b: why this update can't be applied at all (a variable's kind changed). */
  refused?: string | null;
}

// ---- ids ---------------------------------------------------------------------------------------

/** The reserved shape of a mirror's id (`federation/library_ids.py`); a variable's name takes
 *  underscores (`peer_<8>_<name>`, #2128 P4b). */
const MIRROR_SHAPE = /^peer-[a-z2-7]{8}-|^peer_[a-z2-7]{8}_/;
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
  if (item.state !== "shared") return { kind: "detached", led: null, word: t("librarySharing.data.state.detached") };
  if (item.update) {
    return item.local_id
      ? { kind: "waiting", led: "att", word: t("librarySharing.data.state.waiting") }
      : { kind: "first", led: "att", word: t("librarySharing.data.state.first") };
  }
  if (item.owner_online === false) return { kind: "offline", led: "idle", word: t("librarySharing.data.state.offline") };
  if (item.in_sync) return { kind: "in_sync", led: "up", word: t("librarySharing.data.state.inSync") };
  if (item.rejected) return { kind: "turned_down", led: "idle", word: t("librarySharing.data.state.turnedDown") };
  return { kind: "checking", led: "idle", word: t("librarySharing.data.state.checking") };
}

/** The sentence under a detached copy: who ended it, and that the copy is the operator's now. */
export function detachedLine(item: SharedItem): string {
  const who = item.peer_name;
  if (item.end_reason === "stopped") return t("librarySharing.data.detached.stopped");
  if (item.end_reason === "peer_revoked") return t("librarySharing.data.detached.peerRevoked", { peer: who });
  return t("librarySharing.data.detached.ended", { peer: who });
}

export const applyModeWord = (mode: string): string =>
  mode === "auto" ? t("librarySharing.data.mode.auto") : t("librarySharing.data.mode.review");

/** Each kind's words in the active language: its label, the noun a sentence uses (its own word:
 *  a language may capitalise nouns) and why it is shared to use only. Any other kind shows as it
 *  came. */
const KIND_WORDS: Record<string, { label: () => string; noun: () => string; editOff: () => string }> = {
  playbook: {
    label: () => t("librarySharing.data.kind.playbook"),
    noun: () => t("librarySharing.data.noun.playbook"),
    editOff: () => t("librarySharing.data.editOff.playbook"),
  },
  skill: {
    label: () => t("librarySharing.data.kind.skill"),
    noun: () => t("librarySharing.data.noun.skill"),
    editOff: () => t("librarySharing.data.editOff.skill"),
  },
  specialist: {
    label: () => t("librarySharing.data.kind.specialist"),
    noun: () => t("librarySharing.data.noun.specialist"),
    editOff: () => t("librarySharing.data.editOff.specialist"),
  },
  template: {
    label: () => t("librarySharing.data.kind.template"),
    noun: () => t("librarySharing.data.noun.template"),
    editOff: () => t("librarySharing.data.editOff.template"),
  },
  variable: {
    label: () => t("librarySharing.data.kind.variable"),
    noun: () => t("librarySharing.data.noun.variable"),
    editOff: () => t("librarySharing.data.editOff.variable"),
  },
};
const wordsOf = (kind: string) => (Object.hasOwn(KIND_WORDS, kind) ? KIND_WORDS[kind] : null);
export const kindLabel = (kind: string): string => wordsOf(kind)?.label() ?? kind;

/** The noun a sharing screen uses for one kind. */
export const kindNoun = (kind: string): string => wordsOf(kind)?.noun() ?? kind.toLowerCase();

const SECTIONS: Record<string, string> = {
  playbook: PLAYBOOKS_PATH,
  specialist: SPECIALISTS_PATH,
  template: TEMPLATES_PATH,
  variable: VARIABLES_PATH,
};
const sectionPath = (kind: string): string => SECTIONS[kind] ?? SKILLS_PATH;

/** "+ 2 skills" for what goes along with a shared playbook; "" when nothing does. */
export function alongText(n: number | undefined): string {
  if (!n) return "";
  return t("librarySharing.data.along", { count: n, n: String(n) });
}

/** The local item's page: a mirror is an ordinary item in its section. Variables have no page
 *  of their own: the library lands filtered to the one variable (its `?q=`). */
export function itemPath(kind: string, id: string): string {
  if (kind === "variable") return `${VARIABLES_PATH}?q=${encodeURIComponent(id)}`;
  return `${sectionPath(kind)}/${encodeURIComponent(id)}`;
}

/** The *Shared with me* view of one Library section (a view of the section, like the gallery). */
export const SHARED_VIEW = "shared";
export function sharedViewPath(kind: LibraryKind): string {
  return `${sectionPath(kind)}?view=${SHARED_VIEW}`;
}

// ---- the owner's share dialog ------------------------------------------------------------------

/** The headline Goal 5 states, and its limit, in the dialog's own words (#2128 Secrets). */
export const secretsHeadline = (): string => t("librarySharing.data.secrets.headline");
export const secretsBody = (n: number): string => t("librarySharing.data.secrets.body", { count: n, n: String(n) });
export const secretsLimit = (): string => t("librarySharing.data.secrets.limit");

/** The access tiles. `edit` (#2128 P3): the peer can also PROPOSE changes; the owner decides.
 *  Getters: each word is read in the active language when it is shown. */
export const ACCESS_TILES = {
  use: {
    get name() {
      return t("librarySharing.data.access.use");
    },
    get desc() {
      return t("librarySharing.data.access.useDesc");
    },
  },
  edit: {
    get name() {
      return t("librarySharing.data.access.edit");
    },
    get desc() {
      return t("librarySharing.data.access.editDesc");
    },
  },
} as const;

/** Why a kind outside `EDIT_KINDS` offers Use only (#2128 P4). */
export const editOff = (kind: string): string =>
  wordsOf(kind)?.editOff() ?? t("librarySharing.data.editOff.other", { noun: kindNoun(kind) });
/** What the peer chooses for a shared specialist (#2128 P4). */
export const specialistNote = (peer: string): string => t("librarySharing.data.specialistNote", { peer });

/** What the peer gets of a shared template or variable (#2128 P4b). */
export const inputsNote = (kind: string, peer: string): string =>
  kind === "template"
    ? t("librarySharing.data.inputs.template", { peer })
    : t("librarySharing.data.inputs.variable", { peer });

/** What the "Goes along" list says about the items that come with the chosen one. */
export const alongNote = (kind: string, peer: string): string =>
  kind === "template"
    ? t("librarySharing.data.alongNote.template", { peer })
    : kind === "specialist"
      ? t("librarySharing.data.alongNote.specialist", { peer })
      : t("librarySharing.data.alongNote.playbook", { peer });

export const editNote = (peer: string): string => t("librarySharing.data.editNote", { peer });

/** Expiry choices: Never is the default (a sync that silently stops is what this replaces). Each
 *  label is a getter: read in the active language when it is shown. */
export const LIBRARY_EXPIRIES: readonly { label: string; seconds: number | null }[] = [
  {
    get label() {
      return t("librarySharing.data.expiry.never");
    },
    seconds: null,
  },
  {
    get label() {
      return t("librarySharing.data.expiry.days7");
    },
    seconds: 7 * 86400,
  },
  {
    get label() {
      return t("librarySharing.data.expiry.days30");
    },
    seconds: 30 * 86400,
  },
  {
    get label() {
      return t("librarySharing.data.expiry.days90");
    },
    seconds: 90 * 86400,
  },
];

export const whatTheyGet = (peer: string, self: string): string =>
  t("librarySharing.data.whatTheyGet", { peer, self });
