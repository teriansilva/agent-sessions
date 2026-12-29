/** Installer state comes from /api/plugins; the live engine roster remains engineRoster.ts. */
export interface PluginManifest {
  identity: { id: string; label: string; publisher: string; version: string; kind?: string };
  runtime?: { kind: "pty" | "chat" | "api" };
  /** runtime "api" only (#1311): the native protocol and the console agent it drives. */
  api?: { kind: string; source: string };
  install?: { kind: string; authority?: string; package?: string; version?: string; entrypoint?: string };
  signin?: { kind: string; subcommand?: string };
  /** #2591: the agent's own provider settings live on its Settings → Agents page. */
  providers?: { kind: string };
}
export interface PluginEntry {
  manifest: PluginManifest;
  recipe: { artifacts: { url: string; sha256: string; destination: string }[] };
}
export interface PluginReview {
  id: string;
  plugin_id: string;
  source: "signed" | "bundled" | "local";
  sequence: number | null;
  digest: string;
  recipe_digest: string;
  entry: PluginEntry;
  adopted_path: string | null;
  adopted_sha256: string | null;
  expires_at: number;
}
export interface PluginGeneration {
  id: string;
  review: PluginReview;
  required_checks: string[];
  verification: null | {
    digest: string;
    checked_at: number;
    /** `cause`: why a check stopped, as data (#2934): `not_signed_in`, `start_failed`. */
    results: { check: string; passed: boolean; detail: string; version?: string; cause?: string }[];
    /** `offline`: an unattended update's effect-free checks (#1994); `full` (or absent, before
     *  #1994): the human Verify with its confirmed vendor effects. */
    scope?: "full" | "offline";
  };
}
export interface PluginInstallation {
  id: string;
  active?: string | null;
  candidate?: string | null;
  enabled?: boolean | null;
  generations?: PluginGeneration[];
  error?: string;
}
export interface PluginOperation {
  id: string;
  plugin_id: string;
  kind: "install" | "verify" | "signin" | "activate" | "disable" | "remove";
  state: "planned" | "running" | "ready" | "cleanup_pending" | "installed" | "verified" | "complete" | "failed" | "interrupted";
  created_at: number;
  updated_at: number;
  generation_id: string | null;
  review: PluginReview | null;
  review_digest: string | null;
  error: string | null;
  /** Commit order of roster decisions (activate / disable / remove), when recorded (#1741). */
  sequence?: number | null;
  /** `auto-update` for an unattended update's install / check / activation (#1994). */
  actor?: "auto-update" | null;
}
export interface PluginCatalog {
  feed: { state: "ready" | "missing" | "unavailable"; sequence?: number | null; expires_at?: number | null; digest?: string | null; error: string | null;
    source?: "bundled" | "remote" | "unavailable"; stale?: boolean; bundled_digest?: string; release_version?: string;
    definitions_url?: string; history_url?: string; updates_url?: string;
    /** `automatic`: whether automatic updates (the app and installed agents) are on, the one
     *  pause switch (#1994). The catalog itself is always checked. */
    refresh?: { automatic: boolean; last_attempt: number | null; last_success: number | null; error: string | null } | null;
  };
  catalog: { manifest: PluginManifest; digest: string; source?: string | null; installable?: boolean; included?: boolean; reason?: string | null }[];
  plugins: PluginInstallation[];
  operations: PluginOperation[];
  roster_generation: number;
  roster_revision: string | null;
}
/** GET /api/plugins/{id}/generations/{gen}/activation (#1852): what Enable would change, read
 *  before the operator confirms. `refusals` are the live API clients the server refuses this
 *  activation for (their native floor); `activate` re-checks the same rule when it commits. */
export interface PluginActivationPreview {
  /** The version running now: the managed active copy's, or the host binary's where the roster
   *  already asks it. Null when unknown or nothing runs. */
  current: string | null;
  next: string | null;
  /** `next` is lower than `current`: a downgrade. */
  older: boolean;
  refusals: { engine: string; label: string; floor: string }[];
}
export interface PluginAction {
  request_id: string;
  plugin_id: string;
  generation_id: string;
}
/** An activation bound to the state it was confirmed against (#1741): the server refuses it when
 *  the active generation or the roster revision has moved since. */
export interface PluginActivation extends PluginAction {
  expected_active?: string | null;
  expected_revision?: string | null;
}
