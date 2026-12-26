/** Shared artifact repositories between paired instances (#2347 P2), as the operator API
 *  (`src/agent_sessions/routes/federation.py`, `federation/repos.py`, `federation/repo_remote.py`)
 *  returns them. Host side: the access this BattleLab gives a peer to a repository it hosts.
 *  Receiving side: the repositories peers give this BattleLab, read from its mirror. */
import type { ArtifactKind } from "./artifacts";

/** `read` (P2) and `contribute` (P3: also offer items and revisions). The server's `levels` says
 *  which can be given. */
export type RepoAccessLevel = "read" | "contribute" | (string & {});

/** One live grant: `peer_id` may read `repo_id` until `expires_at` (epoch seconds). */
export interface RepoGrant {
  grant_id: string;
  repo_id: string;
  peer_id: string;
  /** The label this operator gave the peer; empty when the peer is unknown. */
  peer_name: string;
  repo_name: string;
  level: RepoAccessLevel;
  expires_at: number;
  revision: number;
  state: string;
  created_at: number;
  ended_at: number | null;
  end_reason: string | null;
  /** Where that instance's operator opens BattleLab in a browser, from its direct endpoint
   *  (#2709); null for a relay-only or unknown address: a link is then copied as a path. */
  link_base?: string | null;
}

/** `GET /api/federation/repos/{id}/access` and `GET /api/federation/repo-access`: the live grants
 *  of trusted peers, plus the levels this build gives and their expiry bounds (seconds). */
export interface RepoAccessList {
  grants: RepoGrant[];
  /** This BattleLab's own federation fingerprint: the id its peers file it under, so the `:peerId`
   *  of a link it copies (#2709). Null when federation has no key yet. */
  host_peer_id?: string | null;
  levels: RepoAccessLevel[];
  default_level: RepoAccessLevel;
  default_expires_in: Record<string, number>;
  max_expires_in_by_level: Record<string, number>;
}

/** One repository a paired instance gives this BattleLab, as last read from its host. */
export interface RemoteRepo {
  peer_id: string;
  peer_name: string;
  /** Whether the host is connected now; false = the list is the one read at `seen_at`. */
  connected: boolean;
  repo_id: string;
  name: string;
  description: string;
  level: RepoAccessLevel;
  expires_at: number;
  revision: number;
  items: number;
  bytes: number;
  quota_bytes: number;
  updated_at: number;
  seen_at: number;
  items_seen_at: number | null;
}

export interface RemoteRepoList {
  repositories: RemoteRepo[];
}

/** Who added an item, in the host's words: the host, THIS instance, or some other instance. */
export type RemoteAddedBy = "host" | "you" | "another instance" | (string & {});

/** A copy of an item's latest revision being made here, or one that failed. */
export interface RemoteCopy {
  state: "copying" | "done" | "failed";
  done_bytes: number;
  total_bytes: number;
  error: string | null;
  /** The server's words for a failed copy. */
  message: string | null;
  artifact_id: string | null;
}

export interface RemoteRepoItem {
  item_id: string;
  title: string;
  why: string;
  kind: ArtifactKind;
  revision: number;
  files: number;
  bytes: number;
  added_by: RemoteAddedBy;
  updated_at: number;
  /** The local copy of the item's LATEST revision, when one exists. */
  here: { artifact_id: string; url: string } | null;
  copy: RemoteCopy | null;
}

/** `GET /api/federation/remote-repos/{peer}/{repo}`: the listing's fields, with `items` the items
 *  themselves (the server's detail replaces the count with the list). */
export interface RemoteRepoDetail extends Omit<RemoteRepo, "items"> {
  items: RemoteRepoItem[];
}

/** `POST …/items/{item}/open`: the copy here (open it), or the copy just started. */
export type RemoteOpen =
  | { state: "done"; artifact_id: string; url: string }
  | (RemoteCopy & { state: "copying" | "failed" });

/** The host's state of one offer (#2347 P3, `repo_outbox`): `sending` → `pulling` → `judging` →
 *  `stored` or `refused`; `unknown` when the access ended before the host could be asked. */
export type RepoOfferState =
  | "sending"
  | "pulling"
  | "judging"
  | "stored"
  | "refused"
  | "unknown"
  | (string & {});

/** One of this BattleLab's offers to a peer's repository (`repo_outbox.view`). */
export interface RepoOffer {
  client_key: string;
  peer_id: string;
  repo_id: string;
  /** The item it is a new revision of; null = a new item. */
  item_id: string | null;
  artifact_id: string;
  artifact_rev: number;
  title: string;
  kind: ArtifactKind;
  files: number;
  bytes: number;
  state: RepoOfferState;
  /** Why it was refused (or ended), as a code; `message` is the server's words for it. */
  reason: string | null;
  message: string | null;
  /** Once stored: the item and the revision the host made of it. */
  result_item: string | null;
  result_rev: number | null;
  created_at: number;
  updated_at: number;
}

/** `GET /api/federation/remote-repos/{peer}/{repo}/offers`, newest first. */
export interface RepoOfferList {
  offers: RepoOffer[];
}

/** Why opening an item failed (`POST …/open`'s `code`, #2709): the item page tells these apart. */
export type RemoteOpenCode =
  | "unpaired"
  | "no_access"
  | "gone"
  | "peer_offline"
  | "busy"
  | "store_full"
  | "checksum"
  | "refused"
  | "bad_answer"
  | "unavailable"
  | (string & {});

/** `GET /api/federation/remote-repos/{peer}/{repo}/items/{item}` (#2709): one item as its deep
 *  link shows it, read on this BattleLab only (opening it is the POST). */
export interface RemoteRepoItemView {
  peer_id: string;
  repo_id: string;
  item_id: string;
  /** Whether this BattleLab is paired with (and trusts) the link's host. */
  paired: boolean;
  peer_name: string;
  connected: boolean;
  seen_at: number | null;
  /** The repository as last listed by the host; null = not shared with this BattleLab (as far
   *  as it knows). */
  repo: { name: string; description: string; level: RepoAccessLevel; expires_at: number } | null;
  item: (Omit<RemoteRepoItem, "copy">) | null;
  copy: RemoteCopy | null;
  /** The newest copy of any revision of this item kept here; it outlives the access. */
  kept: { rev: number; artifact_id: string; url: string; copied_at: number } | null;
}
