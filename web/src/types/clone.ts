/** Clone a repository into a new project folder, and the playbooks found in it (#2519). */

export type CloneFailureKind = "auth" | "host_key" | "not_empty" | "refused" | "busy" | "other";

export interface CloneOperation {
  operation_id: string;
  state: "running" | "done" | "failed";
  result?: { path: string; branch: string | null; head: string | null };
  /** Redacted by the server; never carries the credential. */
  error?: { detail: string; status: number; kind: CloneFailureKind | string };
}

export interface PlaybookCandidate {
  dir: string;
  tree: string;
  /** False when the search ran out of time or bytes before reaching this folder. */
  examined: boolean;
  valid: boolean;
  problem?: string;
  id?: string;
  name?: string;
  version?: string;
  summary?: string;
  flows?: number;
  files?: number;
  inputs_required?: number;
  revision?: string;
  library?: "absent" | "same" | "different";
  library_version?: string;
}

export interface PlaybookDiscovery {
  commit: string | null;
  /** The repository was too large to list in full. */
  partial: boolean;
  candidates: PlaybookCandidate[];
  /** Folders past the candidate cap. */
  more: number;
  /** Folders holding a `playbook.toml` that were not looked at (too deep, or an unusual name). */
  skipped: number;
}
