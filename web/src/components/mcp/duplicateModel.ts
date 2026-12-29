/** Duplicate an MCP server (#2430): two logins for one service in one project. The dialog's pure
 *  logic — the copy's first free name, one row per DISTINCT credential variable (two settings naming
 *  one variable are remapped together), what the form checks before it sends anything, the request
 *  body, and the retry memory: a new credential is stored in Variables BEFORE the duplicate, and a
 *  stored one becomes an "existing" pick, so a retry (a name clash, a stale revision, a lost
 *  response) never stores it again. No React and no fetch here; `duplicateModel.test.ts` pins it. */
import { t as tr } from "../../lib/i18n/runtime";
import { keep, said, type Said } from "../../lib/i18n/said";
import type { McpSetting } from "../../types/mcp";
import { NAME_RE, SECRET_MIN, VARIABLE_RE, nameErrorSaid } from "./mcpModel";
import { VARIABLE_NAME_MAX } from "../../lib/variableNames";

/** The registry's server-name cap (`NAME_RE`); a variable's is `VARIABLE_NAME_MAX` (#2511). */
const NAME_MAX = 32;

/** `<base>_2`, `_3`, … — the first one not taken that still fits `rule` and `max` characters (the
 *  base is shortened, never the number). */
function nextFree(base: string, taken: ReadonlySet<string>, rule: RegExp, max: number): string {
  for (let n = 2; ; n++) {
    const tail = `_${n}`;
    const head = base.slice(0, max - tail.length).replace(/[-_]+$/, "");
    const candidate = `${head}${tail}`;
    if (!taken.has(candidate) && rule.test(candidate)) return candidate;
    if (n > 999) return candidate; // a registry holds at most 64 servers: never reached
  }
}

/** The copy's name: `<name>_2`, or the next number free among the servers listed. */
export const nextFreeName = (name: string, taken: Iterable<string>) => nextFree(name, new Set(taken), NAME_RE, NAME_MAX);

/** A new credential's suggested variable: `<variable>_2`, or the next free among the secrets. */
export const nextFreeVariable = (variable: string, taken: Iterable<string>) =>
  nextFree(variable, new Set(taken), VARIABLE_RE, VARIABLE_NAME_MAX);

/** One credential variable the original names, with the settings that read it. */
export interface CredentialGroup {
  variable: string;
  keys: string[];
  deliver: "env" | "header";
}

/** One row per DISTINCT credential variable, in the order the settings first name them. */
export function credentialGroups(settings: McpSetting[]): CredentialGroup[] {
  const out: CredentialGroup[] = [];
  for (const s of settings) {
    if (s.kind !== "credential") continue;
    const g = out.find((x) => x.variable === s.variable);
    if (g) g.keys.push(s.key);
    else out.push({ variable: s.variable, keys: [s.key], deliver: s.deliver });
  }
  return out;
}

/** What the copy reads for one of the original's variables: an EXISTING library secret (`target`,
 *  the original's own by default), or a NEW one (`newName` + its write-only `secret`). */
export interface DupRow {
  mode: "existing" | "new";
  target: string;
  newName: string;
  secret: string;
}

/** A row nobody has touched yet: keep the original's variable. With an empty library there is
 *  nothing to pick, so it starts on New credential. */
export function defaultRow(group: CredentialGroup, secretNames: ReadonlySet<string>, libraryEmpty: boolean): DupRow {
  return {
    mode: libraryEmpty ? "new" : "existing",
    target: group.variable,
    newName: nextFreeVariable(group.variable, secretNames),
    secret: "",
  };
}

/** The form's errors: kept messages (or the server's words), rendered where they are shown. */
export interface DupErrors {
  name?: Said;
  /** Keyed by the ORIGINAL variable. */
  rows: Record<string, { variable?: Said; value?: Said }>;
}

export const hasErrors = (e: DupErrors) => !!e.name || Object.keys(e.rows).length > 0;

type DupInput = {
  name: string;
  takenNames: ReadonlySet<string>;
  groups: CredentialGroup[];
  rows: Record<string, DupRow>;
  secretNames: ReadonlySet<string>;
};

/** What the form refuses before it sends anything. `takenNames` are the servers listed (plus any
 *  name the server already refused); `secretNames` the library's secrets (plus any this dialog
 *  stored). Keeping the original's variable is always allowed: the request omits it. The messages
 *  are kept, for the dialog that holds them in state ({@link validateDuplicate} says them). */
export function validateDuplicateSaid(input: DupInput): DupErrors {
  const out: DupErrors = { rows: {} };
  const n = nameErrorSaid(input.name);
  if (n) out.name = n;
  else if (input.takenNames.has(input.name)) out.name = keep("mcpWizard.dup.nameTaken", { name: input.name });
  const newNames = new Set<string>();
  for (const g of input.groups) {
    const r = input.rows[g.variable];
    const e: { variable?: Said; value?: Said } = {};
    if (r.mode === "existing") {
      if (!r.target) e.variable = keep("mcpWizard.dup.pickSecret");
      else if (r.target !== g.variable && !input.secretNames.has(r.target)) e.variable = keep("mcp.rows.noSecret");
    } else {
      if (!VARIABLE_RE.test(r.newName)) e.variable = keep("mcp.rows.variableRule");
      else if (input.secretNames.has(r.newName)) e.variable = keep("mcp.rows.variableExists");
      else if (newNames.has(r.newName)) e.variable = keep("mcp.rows.newShared");
      newNames.add(r.newName);
      if (r.secret.length < SECRET_MIN) e.value = keep("mcp.rows.secretMin", { min: String(SECRET_MIN) });
      else if (r.secret !== r.secret.trim()) e.value = keep("mcp.rows.secretSpaces");
    }
    if (Object.keys(e).length) out.rows[g.variable] = e;
  }
  return out;
}

/** {@link validateDuplicateSaid}, said in the active language. */
export function validateDuplicate(input: DupInput): DupErrors {
  const kept = validateDuplicateSaid(input);
  const out: DupErrors = { rows: {} };
  if (kept.name) out.name = said(tr, kept.name);
  for (const [v, e] of Object.entries(kept.rows))
    out.rows[v] = {
      ...(e.variable !== undefined ? { variable: said(tr, e.variable) } : {}),
      ...(e.value !== undefined ? { value: said(tr, e.value) } : {}),
    };
  return out;
}

/** Store every NEW credential as a Variables secret, one request each, exactly as the wizard does.
 *  A stored row becomes an EXISTING pick of the name it was stored under, its typed value dropped:
 *  a retry then sends that name and never stores it twice. Stops at the first refusal. */
export async function storeNewSecrets(
  groups: CredentialGroup[],
  rows: Record<string, DupRow>,
  create: (name: string, value: string) => Promise<unknown>,
  errorText: (e: unknown) => Said,
): Promise<{ rows: Record<string, DupRow>; created: string[]; failed?: { variable: string; message: Said } }> {
  const out = { ...rows };
  const created: string[] = [];
  for (const g of groups) {
    const r = out[g.variable];
    if (r.mode !== "new") continue;
    try {
      await create(r.newName, r.secret);
    } catch (e) {
      return { rows: out, created, failed: { variable: g.variable, message: errorText(e) } };
    }
    out[g.variable] = { ...r, mode: "existing", target: r.newName, secret: "" };
    created.push(r.newName);
  }
  return { rows: out, created };
}

/** The remap the request sends: only variables whose pick differs from the original's. */
export function remap(groups: CredentialGroup[], rows: Record<string, DupRow>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const g of groups) {
    const r = rows[g.variable];
    if (r.mode === "existing" && r.target && r.target !== g.variable) out[g.variable] = r.target;
  }
  return out;
}

/** `POST …/duplicate`'s body. One `requestId` per dialog: a retry after a lost response gets the
 *  copy that request already made, never a second one. */
export function duplicateBody(input: {
  name: string;
  label: string;
  groups: CredentialGroup[];
  rows: Record<string, DupRow>;
  expected: number;
  requestId: string;
}) {
  const variables = remap(input.groups, input.rows);
  return {
    name: input.name.trim(),
    ...(input.label.trim() ? { label: input.label.trim() } : {}),
    ...(Object.keys(variables).length ? { variables } : {}),
    expected_updated_at: input.expected,
    request_id: input.requestId,
  };
}

/** Where a refusal from the route belongs: on the name field, on the row whose pick it names, or
 *  under the form. */
export function refusalPlace(
  message: string,
  groups: CredentialGroup[],
  rows: Record<string, DupRow>,
  refusal: { code?: string; concerns?: string } = {},
): { field: "name" } | { field: "row"; variable: string } | { field: "form" } {
  const { code, concerns } = refusal;
  // The server names what it refused (#2933). An older server sends no code: then its English
  // words are matched, for one release.
  let secret: string | undefined;
  if (code !== undefined) {
    if (NAME_CODES.has(code)) return { field: "name" };
    if (code === "secret_unknown" || code === "secret_not_secret") secret = concerns;
  } else {
    if (/server named|^a name is|^names starting with/.test(message)) return { field: "name" };
    const m = message.match(/^no secret named (\S+) in Variables$/) ?? message.match(/^(\S+) in Variables is not a secret$/);
    secret = m?.[1];
  }
  if (secret) {
    const g = groups.find((x) => rows[x.variable]?.target === secret);
    if (g) return { field: "row", variable: g.variable };
  }
  return { field: "form" };
}

/** The refusals of the copy's name (`mcp_registry._check_name`). */
const NAME_CODES = new Set(["name_invalid", "name_reserved", "name_taken"]);

/** Whether a refusal says the name is taken: by its code, else (an older server) its words. */
export const nameTaken = (message: string, refusal: { code?: string } = {}): boolean =>
  refusal.code !== undefined ? refusal.code === "name_taken" : /exists/.test(message);

/** Whether a 409 says the server changed since it was loaded: by code, else its words. */
export const serverChanged = (message: string, refusal: { code?: string } = {}): boolean =>
  refusal.code !== undefined ? refusal.code === "server_changed" : /changed/.test(message);

/** `nc_pass_2 stays in Variables.` / `a and b stay in Variables.` Kept: the page shows it later. */
export function staysSaid(created: string[]): Said {
  if (!created.length) return "";
  const list: Said =
    created.length === 1
      ? created[0]
      : keep("mcpWizard.dup.listAnd", { head: created.slice(0, -1).join(", "), last: created[created.length - 1] });
  return keep("mcpWizard.dup.stays", { count: created.length, list });
}

/** {@link staysSaid}, said in the active language. */
export const staysWords = (created: string[]): string => said(tr, staysSaid(created));

/** The copy's page says what it is and what it still needs (it is enabled nowhere). Kept: it is
 *  the notice of the page the dialog lands on. */
export function duplicatedSaid(original: string, copy: string, variables: Record<string, string>): Said {
  const reads = Object.values(variables);
  return reads.length
    ? keep("mcpWizard.dup.duplicatedReading", { original, copy, variables: reads.join(", ") })
    : keep("mcpWizard.dup.duplicated", { original, copy });
}

/** {@link duplicatedSaid}, said in the active language. */
export const duplicatedWords = (original: string, copy: string, variables: Record<string, string>): string =>
  said(tr, duplicatedSaid(original, copy, variables));
