// Builds the /ws/term URL for a session. Pure (reads only location) so the new-session
// param wiring is unit-testable. A fresh session adds ?new=1&cwd=&bypass=; the server
// only acts on those when it actually launches — once a master exists it ATTACHes and
// ignores them, so it's safe to keep sending them across reconnects.

export interface FreshSession {
  /** A pickable project cwd to launch the new session in. */
  cwd: string;
  /** Permission-bypass choice (claude --dangerously-skip-permissions); default on. */
  bypass: boolean;
  /** The model the new-session form chose (#1189). Absent or `default` ⇒ no `model` param, which
   *  is exactly the launch before a model could be chosen. The server validates it. */
  model?: string;
  /** Started from a specialist (#1693): the version the form saw. The server re-validates it
   *  against this agent and model, takes a capacity slot, and refuses (4422) with its reason. */
  specialist?: { id: string; version: number };
  /** Library skills for a plain session (#2849), by id; never beside a specialist. */
  skills?: string[];
  /** API first (#1728): `automatic` when this client was its family's DEFAULT on the form, so the
   *  server refuses it (4412) if the default has moved since; `explicit` for the operator's own
   *  pick. Absent ⇒ no param — the launch an older form made. */
  choice?: "automatic" | "explicit";
}

export function termWsUrl(
  engine: string,
  id: string,
  have: number,
  fresh?: FreshSession,
  opts?: {
    fp?: string;
    tabId?: string;
    force?: boolean;
    cols?: number;
    rows?: number;
    label?: string;
  },
): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const key = `${encodeURIComponent(engine)}:${encodeURIComponent(id)}`;
  const params = new URLSearchParams({ have: String(have) });
  if (fresh) {
    params.set("new", "1");
    params.set("cwd", fresh.cwd);
    params.set("bypass", fresh.bypass ? "1" : "0");
    if (fresh.model && fresh.model !== "default") params.set("model", fresh.model);
    if (fresh.specialist) {
      params.set("specialist", fresh.specialist.id);
      params.set("specialist_version", String(fresh.specialist.version));
    }
    if (fresh.skills?.length) params.set("skills", fresh.skills.join(","));
    if (fresh.choice) params.set("choice", fresh.choice);
  }
  // Per-tab claim (#184): fp + tab let the server's SessionRegistry recognise
  // owner vs secondary; force=1 demotes the current owner.
  if (opts?.fp) params.set("fp", opts.fp);
  if (opts?.tabId) params.set("tab", opts.tabId);
  if (opts?.force) params.set("force", "1");
  // Display-only device name for the take-over gate (#293). The server stores it on the
  // owner record and echoes it to other devices; it is never used for authorization.
  if (opts?.label) params.set("label", opts.label);
  // Initial grid (#227): tell the server our real size up front so the PTY (and a launched
  // agent) starts at the right width instead of 80x24 → reflow garbling on the first resize.
  if (opts?.cols) params.set("cols", String(opts.cols));
  if (opts?.rows) params.set("rows", String(opts.rows));
  return `${proto}://${location.host}/ws/term/${key}?${params.toString()}`;
}
