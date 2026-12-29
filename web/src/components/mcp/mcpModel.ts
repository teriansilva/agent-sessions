/** Library → MCP servers (#2163 P1c): the pages' pure logic — what a state, a source, a check and a
 *  project row SAY, the settings editor's rows ↔ the API's settings, and what Enable does per
 *  project. No React and no fetch here, so `mcpModel.test.ts` pins every word and every decision. */
import { STOCK_BRAND } from "../../app/brand";
import { formatDate, siteLocale } from "../../lib/i18n/format";
import { t as tr } from "../../lib/i18n/runtime";
import { keep, said, type Said } from "../../lib/i18n/said";
import { VARIABLE_NAME_RE } from "../../lib/variableNames";
import type {
  McpCheckRow,
  McpCheckState,
  McpCredentialSource,
  McpProjectStatus,
  McpServerDetail,
  McpServerSummary,
  McpSetting,
  McpSettingInput,
  McpSignIn,
  McpSource,
} from "../../types/mcp";

/** An LED tone. Status colours mean state only (design.md): `up` ready / passed, `att` it needs
 *  the operator (amber), `down` only for a check that really failed, `idle` a choice or nothing yet. */
export type Tone = "up" | "att" | "down" | "idle";

/** `mcp_registry.NAME_RE`, the reserved prefix, and the variables store's name rule. */
export const NAME_RE = /^[a-z][a-z0-9_-]{1,31}$/;
export const RESERVED_PREFIX = "battlelab_";
export const VARIABLE_RE = VARIABLE_NAME_RE;
export const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
export const HEADER_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
/** `template_secrets.SECRET_MIN`. */
export const SECRET_MIN = 8;

export function urlHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** The index's source column: what it is, then how it runs. */
export function sourceLine(server: Pick<McpServerSummary, "source" | "settings">): {
  kind: string;
  main: string;
  sub: string;
} {
  const s = server.source;
  if (s.kind === "remote") {
    const headers = server.settings
      .filter((x) => x.kind !== "plain")
      .map((x) => (x.kind === "sign_in" ? tr("mcpModel.server.source.signIn") : tr("mcpModel.server.source.header", { key: x.key })));
    return {
      kind: "remote",
      main: urlHost(s.url),
      sub: ["HTTP", ...headers].join(" · "),
    };
  }
  return { kind: s.kind, main: `${s.package} ${s.version}`, sub: tr("mcpModel.server.source.stdio") };
}

/** The short source chip on a server page (`NPM · 0.14.2`, `REMOTE · mcp.example.com`). */
export function sourceChip(source: McpSource): string {
  return source.kind === "remote"
    ? `remote · ${urlHost(source.url)}`
    : `${source.kind} · ${source.version}`;
}

/** The index's and the server page's status: an LED tone and its words. */
export function stateView(
  state: McpServerSummary["state"],
  projectName: (id: string) => string = (id) => id,
): { tone: Tone; words: string } {
  const ps = state.projects ?? [];
  const count = { count: ps.length, n: String(ps.length) };
  switch (state.kind) {
    case "ready":
      return { tone: "up", words: tr("mcpModel.server.state.ready") };
    case "needs_credentials":
      return { tone: "att", words: tr("mcpModel.server.state.needsCredentials", count) };
    case "needs_sign_in":
      return { tone: "att", words: tr("mcpModel.server.state.needsSignIn") };
    case "needs_check":
      return {
        tone: "att",
        words:
          ps.length === 1
            ? tr("mcpModel.server.state.needsCheckIn", { project: projectName(ps[0]) })
            : tr("mcpModel.server.state.needsCheckCount", count),
      };
    case "failing":
      return {
        tone: "down",
        words:
          ps.length === 1
            ? tr("mcpModel.server.state.failingIn", { project: projectName(ps[0]) })
            : tr("mcpModel.server.state.failingCount", count),
      };
    case "disabled":
      return { tone: "idle", words: tr("mcpModel.server.state.disabled") };
    case "not_enabled":
    default:
      return { tone: "idle", words: tr("mcpModel.server.state.notEnabled") };
  }
}

/** `3 of 4 projects` / `All projects` / `No projects`. */
export function projectsSummary(
  server: Pick<McpServerSummary, "projects" | "enabled_projects" | "project_count">,
): string {
  if (server.projects === "all") return tr("mcpModel.server.projects.all");
  const n = server.enabled_projects.length;
  if (n === 0) return tr("mcpModel.server.projects.none");
  return tr("mcpModel.server.projects.some", { count: server.project_count, n: String(n), total: String(server.project_count) });
}

export function credentialWords(c: McpCredentialSource): string {
  switch (c) {
    case "own":
      return tr("mcpModel.server.credentials.own");
    case "shared":
      return tr("mcpModel.server.credentials.shared");
    case "delivered":
      return tr("mcpModel.server.credentials.delivered");
    case "missing":
      return tr("mcpModel.server.credentials.missing");
    case "none_needed":
      return tr("mcpModel.server.credentials.noneNeeded");
  }
}

/** `today 14:02`, `yesterday 18:40`, `3 Nov` — local time, from epoch SECONDS. */
export function when(at: number | null | undefined, now: Date = new Date()): string {
  if (!at) return "";
  const d = new Date(at * 1000);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86_400_000);
  if (diff === 0) return tr("mcpModel.server.when.today", { hm });
  if (diff === 1) return tr("mcpModel.server.when.yesterday", { hm });
  return formatDate(d, { day: "numeric", month: "short" }, siteLocale("GB"));
}

/** A project row's check column. `stale` means the resolved set (a credential, a setting, the
 *  source) changed since its last check: amber, it needs the operator, nothing failed. */
export function checkView(
  check: McpCheckState,
  checkedAt: number | null,
  now?: Date,
): { tone: Tone; words: string } {
  const t = when(checkedAt, now);
  switch (check) {
    case "passed":
      return { tone: "up", words: t ? tr("mcpModel.server.check.passedAt", { when: t }) : tr("mcpModel.server.check.passed") };
    case "failed":
      return { tone: "down", words: t ? tr("mcpModel.server.check.failedAt", { when: t }) : tr("mcpModel.server.check.failed") };
    case "stale":
      return { tone: "att", words: tr("mcpModel.server.check.stale") };
    case "needs_credentials":
      return { tone: "idle", words: tr("mcpModel.server.check.notRun") };
    case "not_run":
    default:
      return { tone: "idle", words: tr("mcpModel.server.check.notRun") };
  }
}

/** A project page's MCP servers section (#2163 P2): the servers chosen for that project — every
 *  project, or this one by name — including a disabled one, which says so. Needs the list read
 *  with `?project=`, so each server carries this project's row; one without it is left out. */
export function serversForProject(
  servers: McpServerSummary[],
  projectId: string,
): (McpServerSummary & { project: McpProjectStatus })[] {
  return servers.filter(
    (s): s is McpServerSummary & { project: McpProjectStatus } =>
      s.project?.project_id === projectId && (s.projects === "all" || s.projects.includes(projectId)),
  );
}

/** One row of that section: what the source is, and whether a new session here gets the tools.
 *  Amber whenever it is on for the project but not delivered (credentials missing, no check yet, a
 *  stale one) — it needs the operator, nothing broke; red only for a check that failed. */
export function projectRowView(
  server: Pick<McpServerSummary, "enabled" | "source" | "settings" | "tool_count">,
  row: McpProjectStatus,
  now?: Date,
): { tone: Tone; words: string; sub: string; credential: string | null } {
  const src = sourceLine(server);
  const tools = server.tool_count > 0 ? tr("mcpModel.server.row.tools", { count: server.tool_count, n: String(server.tool_count) }) : "";
  const sub = [src.kind, src.main, tools]
    .filter(Boolean)
    .join(" · ");
  const credential =
    row.credentials === "own" || row.credentials === "shared" || row.credentials === "delivered"
      ? credentialWords(row.credentials)
      : null;
  if (!server.enabled) return { tone: "idle", words: tr("mcpModel.server.row.disabled"), sub, credential };
  if (row.credentials === "missing")
    return {
      tone: "att",
      words: row.missing.length ? tr("mcpModel.server.row.needs", { names: row.missing.join(", ") }) : tr("mcpModel.server.row.needsCredentials"),
      sub,
      credential,
    };
  if (row.check === "not_run" || row.check === "needs_credentials")
    return { tone: "att", words: tr("mcpModel.server.row.needsCheck"), sub, credential };
  return { ...checkView(row.check, row.checked_at, now), sub, credential };
}

/** A check step's label; a step this page doesn't know is shown as the server named it. */
export function stepLabel(step: string): string {
  switch (step) {
    case "settings":
      return tr("mcpModel.server.step.settings");
    case "installed":
      return tr("mcpModel.server.step.installed");
    case "started":
      return tr("mcpModel.server.step.started");
    case "handshake":
      return tr("mcpModel.server.step.handshake");
    case "tools":
      return tr("mcpModel.server.step.tools");
    case "probe":
      return tr("mcpModel.server.step.probe");
    case "timeout":
      return tr("mcpModel.server.step.timeout");
    case "stderr":
      return tr("mcpModel.server.step.stderr");
    default:
      return step;
  }
}

/** A check row's headline, kept (a page that reports a check later holds it). */
export function verdictWordsSaid(row: Pick<McpCheckRow, "outcome">): Said {
  if (row.outcome === "passed") return keep("mcpModel.server.check.passed");
  if (row.outcome === "superseded") return keep("mcpModel.server.verdict.superseded");
  return keep("mcpModel.server.check.failed");
}

/** A check row's verdict: the headline and which step stopped it. */
export function verdict(row: McpCheckRow): { tone: Tone; words: string; sub: string } {
  if (row.outcome === "passed") return { tone: "up", words: said(tr, verdictWordsSaid(row)), sub: "" };
  if (row.outcome === "superseded")
    return {
      tone: "att",
      words: said(tr, verdictWordsSaid(row)),
      sub: tr("mcpModel.server.verdict.supersededSub"),
    };
  const steps = row.steps.filter((s) => s.step !== "stderr");
  const at = steps.findIndex((s) => !s.ok);
  return {
    tone: "down",
    words: said(tr, verdictWordsSaid(row)),
    sub: at >= 0 ? tr("mcpModel.server.verdict.step", { at: String(at + 1), total: String(steps.length), label: stepLabel(steps[at].step) }) : "",
  };
}

/** The tools of the newest PASSING check at the server's current revision (Overview, the probe
 *  picker). Empty when none passed yet. */
export function currentTools(checks: McpCheckRow[], rev: number): string[] {
  const row = checks.find((c) => c.outcome === "passed" && c.rev === rev);
  return row ? row.tools : [];
}

/** A variable name for a new credential: `<server>_<key>`, folded to the store's rule. */
export function variableNameFor(serverName: string, key: string): string {
  let n = `${serverName}_${key}`
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[^a-z]+/, "")
    .replace(/_+$/, "");
  if (!n) n = "mcp_credential";
  return n.slice(0, 32).replace(/_+$/, "");
}

/** A name for the server from what the operator typed as its source. */
export function suggestName(source: McpSource): string {
  let host = "";
  if (source.kind === "remote") {
    try {
      host = new URL(source.url).hostname;
    } catch {
      return "";
    }
  }
  const raw =
    source.kind === "remote"
      ? (host.split(".").find((p) => p && p !== "mcp" && p !== "www") ?? "")
      : (source.package.split("/").pop() ?? "").replace(/[-_.]?mcp[-_.]?(server)?$/i, "").replace(/^mcp[-_.]/i, "");
  const n = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, 32)
    .replace(/[-_]+$/, "");
  return NAME_RE.test(n) && !n.startsWith(RESERVED_PREFIX) ? n : "";
}

/** Why a server name is refused, kept (rendered where it is shown); "" when it is fine. */
export function nameErrorSaid(name: string, product: string = STOCK_BRAND.name): Said {
  if (!name) return keep("mcpModel.server.name.empty");
  if (!NAME_RE.test(name)) return keep("mcpModel.server.name.rule");
  if (name.startsWith(RESERVED_PREFIX)) return keep("mcpModel.server.name.reserved", { prefix: RESERVED_PREFIX, product });
  return "";
}

export const nameError = (name: string, product: string = STOCK_BRAND.name): string =>
  said(tr, nameErrorSaid(name, product));

// ---- the settings editor -------------------------------------------------------------------------

/** One editor row. A credential is either a NEW secret (its value is typed here, write-only, and
 *  sent once to Variables) or an EXISTING Variables secret picked by name. */
export interface SettingRow {
  rid: string;
  key: string;
  kind: "plain" | "credential" | "sign_in";
  value: string;
  credMode: "new" | "existing";
  variable: string;
  /** New credentials only: the value, never read back. */
  secret: string;
  prefix: string;
}

let ridSeq = 0;
export const newRid = () => `r${++ridSeq}`;

export function blankRow(kind: SettingRow["kind"] = "plain"): SettingRow {
  return { rid: newRid(), key: "", kind, value: "", credMode: "new", variable: "", secret: "", prefix: "" };
}

/** The server's stored settings as editor rows: credentials name an existing variable. */
export function rowsFromSettings(settings: McpSetting[]): SettingRow[] {
  return settings.map((s) =>
    s.kind === "plain"
      ? { ...blankRow("plain"), key: s.key, value: s.value }
      : s.kind === "sign_in"
        ? { ...blankRow("sign_in"), key: s.key, credMode: "existing", variable: s.variable }
        : {
          ...blankRow("credential"),
          key: s.key,
          credMode: "existing",
          variable: s.variable,
          prefix: s.prefix,
        },
  );
}

/** A row's errors: kept messages (or the server's words), rendered where they are shown. */
export interface RowErrors {
  key?: Said;
  value?: Said;
  variable?: Said;
}

/** Validate the rows for a transport; `errors` is keyed by row id, empty when all is well.
 *  `existingSecrets` are the Variables secrets' names (a NEW credential must not reuse one).
 *  The messages are kept, for a page that holds them in state ({@link validateRows} says them). */
export function validateRowsSaid(
  rows: SettingRow[],
  transport: "stdio" | "http",
  existingSecrets: ReadonlySet<string>,
): Record<string, RowErrors> {
  const out: Record<string, RowErrors> = {};
  const seen = new Set<string>();
  const newNames = new Set<string>();
  for (const r of rows) {
    const e: RowErrors = {};
    const key = r.key.trim();
    if (transport === "stdio") {
      if (!ENV_KEY_RE.test(key)) e.key = keep("mcpModel.server.rows.envKey");
    } else if (!HEADER_KEY_RE.test(key)) e.key = keep("mcpModel.server.rows.headerKey");
    const folded = transport === "http" ? key.toLowerCase() : key;
    if (!e.key && seen.has(folded)) e.key = keep("mcpModel.server.rows.once");
    seen.add(folded);
    if (r.kind === "sign_in") {
      // #2472: a sign-in supplies a remote server's Authorization header, once, and names the
      // Variables entry that keeps it. It has no value to type.
      if (transport !== "http") e.key = keep("mcpModel.server.rows.signInRemoteOnly");
      else if (!e.key && key.toLowerCase() !== "authorization") e.key = keep("mcpModel.server.rows.signInAuthorization");
      if (!VARIABLE_RE.test(r.variable)) e.variable = keep("mcpModel.server.rows.variableRule");
      else if (existingSecrets.has(r.variable)) e.variable = keep("mcpModel.server.rows.signInTaken");
    }
    if (r.kind === "credential") {
      if (!VARIABLE_RE.test(r.variable)) e.variable = keep("mcpModel.server.rows.variableRule");
      else if (r.credMode === "new" && existingSecrets.has(r.variable)) e.variable = keep("mcpModel.server.rows.variableExists");
      else if (r.credMode === "new" && newNames.has(r.variable)) e.variable = keep("mcpModel.server.rows.newShared");
      if (r.credMode === "new") {
        newNames.add(r.variable);
        if (r.secret.length < SECRET_MIN) e.value = keep("mcpModel.server.rows.secretMin", { min: String(SECRET_MIN) });
        else if (r.secret !== r.secret.trim()) e.value = keep("mcpModel.server.rows.secretSpaces");
      }
      if (r.credMode === "existing" && !e.variable && !existingSecrets.has(r.variable))
        e.variable = keep("mcpModel.server.rows.noSecret");
    }
    if (Object.keys(e).length) out[r.rid] = e;
  }
  return out;
}

/** {@link validateRowsSaid}, said in the active language. */
export function validateRows(
  rows: SettingRow[],
  transport: "stdio" | "http",
  existingSecrets: ReadonlySet<string>,
): Record<string, RowErrors> {
  const out: Record<string, RowErrors> = {};
  for (const [rid, e] of Object.entries(validateRowsSaid(rows, transport, existingSecrets))) {
    const said_: RowErrors = {};
    for (const k of ["key", "value", "variable"] as const) if (e[k] !== undefined) said_[k] = said(tr, e[k]);
    out[rid] = said_;
  }
  return out;
}

/** The rows as the API's settings (after any new credential has been stored in Variables). */
export function settingsFromRows(rows: SettingRow[], transport: "stdio" | "http"): McpSettingInput[] {
  return rows.map((r) =>
    r.kind === "plain"
      ? { key: r.key.trim(), kind: "plain", value: r.value }
      : r.kind === "sign_in"
        ? { key: r.key.trim(), kind: "sign_in", variable: r.variable }
        : {
          key: r.key.trim(),
          kind: "credential",
          variable: r.variable,
          ...(transport === "http" && r.prefix ? { prefix: r.prefix } : {}),
        },
  );
}

/** How a row reaches the server, for the "Delivered as" column. */
export function deliveredAs(row: Pick<SettingRow, "key" | "kind" | "prefix">, transport: "stdio" | "http") {
  const key = row.key.trim() || "…";
  return transport === "stdio"
    ? { how: tr("mcpModel.server.delivered.env"), what: key }
    : {
        how: tr("mcpModel.server.delivered.header"),
        what: `${key}: ${row.kind === "sign_in" ? "Bearer " : row.kind === "credential" && row.prefix ? row.prefix : ""}…`,
      };
}

// ---- signing in (#2472) --------------------------------------------------------------------------

/** The Variables name suggested for a server's sign-in: `<server>_sign_in`, as the server does. */
export function signInVariableFor(serverName: string): string {
  let stem = serverName
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!stem) stem = "mcp";
  if (!/^[a-z]/.test(stem)) stem = `m${stem}`;
  return `${stem.slice(0, 32 - "_sign_in".length)}_sign_in`;
}

/** A row that signs in: the Authorization header, kept under the suggested name. */
export function signInRow(serverName: string): SettingRow {
  return { ...blankRow("sign_in"), key: "Authorization", credMode: "existing", variable: signInVariableFor(serverName) };
}

export const hasSignIn = (settings: readonly Pick<McpSetting, "kind">[]) => settings.some((s) => s.kind === "sign_in");

/** The server page's sign-in line: an LED tone, its words, and what to say underneath. */
export function signInView(
  s: McpSignIn,
  now: Date = new Date(),
  product: string = STOCK_BRAND.name,
): { state: "out" | "in" | "needs"; tone: Tone; words: string; sub: string } {
  if (!s.signed_in)
    return {
      state: "out",
      tone: "idle",
      words: tr("mcpModel.server.signIn.out"),
      sub: tr("mcpModel.server.signIn.outSub", { product }),
    };
  const host = s.issuer_host;
  if (s.needs_sign_in) {
    const at = when(s.refused_at, now);
    return {
      state: "needs",
      tone: "att",
      words: tr("mcpModel.server.state.needsSignIn"),
      sub: host ? tr("mcpModel.server.signIn.needsSubAt", { host, when: at }) : tr("mcpModel.server.signIn.needsSub", { when: at }),
    };
  }
  return {
    state: "in",
    tone: "up",
    words: tr("mcpModel.server.signIn.in", { when: when(s.signed_in_at, now) }),
    sub: host ? tr("mcpModel.server.signIn.inSubAt", { host }) : tr("mcpModel.server.signIn.inSub"),
  };
}

/** What the page says when the browser comes back from the provider (`?sign_in=<word>`), kept:
 *  the page holds it as its first notice. */
export function signInOutcomeSaid(word: string | null): { ok: boolean; words: Said } | null {
  switch (word) {
    case "ok":
      return { ok: true, words: keep("mcpModel.server.signIn.outcome.ok") };
    case "unchecked":
      return { ok: false, words: keep("mcpModel.server.signIn.outcome.unchecked") };
    case "declined":
      return { ok: false, words: keep("mcpModel.server.signIn.outcome.declined") };
    case "refused":
      return { ok: false, words: keep("mcpModel.server.signIn.outcome.refused") };
    case "changed":
      return { ok: false, words: keep("mcpModel.server.signIn.outcome.changed") };
    case "busy":
      return { ok: false, words: keep("app.mcp.signIn.busy") };
    case "expired":
      return { ok: false, words: keep("mcpModel.server.signIn.outcome.expired") };
    default:
      return null;
  }
}

/** {@link signInOutcomeSaid}, said in the active language. */
export function signInOutcome(word: string | null): { ok: boolean; words: string } | null {
  const o = signInOutcomeSaid(word);
  return o && { ok: o.ok, words: said(tr, o.words) };
}

/** Arguments: one per line, blank lines dropped. */
export const argsFromText = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

// ---- enabling ------------------------------------------------------------------------------------

/** What Enable does for one project row:
 *  - `ready`: a check passed for its current set — turn it on;
 *  - `check`: it has credentials (its own, or none are needed) but no passing check — run its check
 *    first, and turn it on only if that passes;
 *  - `bind`: it has none but the shared credentials exist — bind them to it (Variables), then as
 *    `check` (a passing shared check already counts: the set is the same);
 *  - `blocked`: no credentials and nothing shared to use — "Add credentials first". */
export type EnableAction = "ready" | "check" | "bind" | "blocked";

export function enableAction(row: McpProjectStatus, sharedAvailable: boolean): EnableAction {
  if (row.credentials === "missing") return sharedAvailable ? "bind" : "blocked";
  return row.check === "passed" ? "ready" : "check";
}

/** Whether the library (shared) values resolve: every credential the server names is set. */
export const sharedAvailable = (detail: Pick<McpServerDetail, "status">) =>
  detail.status.shared.missing.length === 0;

/** The variables each `bind` project needs bound, grouped per variable: `{api_key: [pid, …]}`. */
export function bindPlan(rows: McpProjectStatus[], chosen: ReadonlySet<string>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const r of rows) {
    if (!chosen.has(r.project_id) || r.credentials !== "missing") continue;
    for (const v of r.missing) (out[v] ??= []).push(r.project_id);
  }
  return out;
}

/** The project list to PUT after Enable: in Selected mode, exactly the chosen projects that ended
 *  up with a passing check. */
export const finalProjects = (chosen: readonly string[], passed: ReadonlySet<string>) =>
  chosen.filter((p) => passed.has(p));

/** The project list after one switch flips on the server page. `all` turned off for one project
 *  becomes every OTHER project, explicitly. */
export function toggledProjects(
  current: "all" | string[],
  every: readonly string[],
  pid: string,
  on: boolean,
): "all" | string[] {
  if (current === "all" && on) return "all";
  const list = current === "all" ? [...every] : [...current];
  if (on) return list.includes(pid) ? list : [...list, pid];
  return list.filter((p) => p !== pid);
}
