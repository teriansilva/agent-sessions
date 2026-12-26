/** One status for every agent surface (#1408): the roster row, its mode chips, the counts, the
 *  filters and the agent page header all read THIS presenter, so they cannot disagree.
 *
 *  Status comes from three sources — the live roster (`/api/engines`), the installer catalog
 *  (`/api/plugins`: install rows, catalog entries, pending operations) and the roster's
 *  `problems` (invalid manifests) — ranked by the precedence matrix in #1408, worst first:
 *
 *    1 Invalid · 2 Retiring · 3 Setting up · 4 Disabled · 5 Needs setup ·
 *    6 Not installed (console) / Unavailable (API) · 7 Update available · 8 Ready
 *
 *  Nothing here names an engine: grouping reads the manifest's `api.source`. */
import { STOCK_BRAND } from "../../app/brand";
import { isActive } from "../../app/engineRoster";
import { t } from "../../lib/i18n/runtime";
import english from "../../locales/en/agents.json" with { type: "json" };
import type { EngineInfo, EngineProblem } from "../../types/api";
import type { PluginCatalog, PluginGeneration, PluginInstallation, PluginManifest, PluginReview } from "../../types/plugins";
import { pendingOperation, setupPath, verifiedGeneration } from "../plugins/model";

/** An LED tone (docs/design.md §3): up = working, deg = needs the operator, down = broken,
 *  idle = neither (disabled, retiring). */
export type Tone = "up" | "idle" | "deg" | "down";

export interface StatusAction {
  label: string;
  to: string;
}

export interface Status {
  /** 1 (worst) … 8 (Ready): the matrix order. */
  rank: number;
  word: string;
  /** The English word, for the `data-status` marker: the same in every language. A status built
   *  elsewhere without one is marked with its word. */
  marker?: string;
  tone: Tone;
  /** The one inline action a row or header offers, when the operator is needed. */
  action: StatusAction | null;
  /** Why, when the word alone is not enough (retiring / unavailable reason). */
  reason: string | null;
}

export const READY_RANK = 8;

/** Each status's word, read in the UI language when the status is built. */
const WORDS = {
  invalid: () => t("agents.status.invalid"),
  retiring: () => t("agents.status.retiring"),
  settingUp: () => t("agents.status.settingUp"),
  disabled: () => t("agents.status.disabled"),
  needsSetup: () => t("agents.status.needsSetup"),
  notInstalled: () => t("agents.status.notInstalled"),
  unavailable: () => t("agents.status.unavailable"),
  updateAvailable: () => t("agents.status.updateAvailable"),
  ready: () => t("agents.status.ready"),
} as const;

/** The English catalog's text of `agents.<key>` (under Vite it arrives compiled: `["text"]`). */
function englishText(key: string): string {
  const source: unknown = (english as Record<string, unknown>)[key];
  if (Array.isArray(source)) return source.join("");
  return typeof source === "string" ? source : key;
}

const status = (
  rank: number,
  key: keyof typeof WORDS,
  tone: Tone,
  action: StatusAction | null = null,
  reason: string | null = null,
): Status => ({ rank, word: WORDS[key](), marker: englishText(`status.${key}`), tone, action, reason });

/** The installer's view of one id, shared by live and saved-only agents. */
function installer(id: string, data: PluginCatalog | null) {
  const row: PluginInstallation | undefined = data?.plugins.find((p) => p.id === id);
  const candidate = row?.generations?.find((g) => g.id === (row.candidate ?? row.active));
  const active = row?.generations?.find((g) => g.id === row.active);
  const entry = data?.catalog.find((c) => c.manifest.identity.id === id);
  const operation = data?.operations
    .filter((o) => o.plugin_id === id && pendingOperation(o))
    .sort((x, y) => y.created_at - x.created_at)[0];
  return { row, candidate, active, entry, operation };
}

type CatalogEntry = PluginCatalog["catalog"][number];

/** The three components of an exact `X.Y.Z` as digit strings without leading zeros, so they
 *  order exactly at any length (as Python's ints do on the server), never through `Number`. */
const exactVersion = (version: string | undefined) => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? "");
  return m ? [m[1], m[2], m[3]].map((part) => part.replace(/^0+(?=\d)/, "")) : null;
};

/** Numeric order of two digit strings without leading zeros: longer is larger, then by digits. */
const lower = (a: string, b: string) => (a.length !== b.length ? a.length < b.length : a < b);

/** The catalog pins a LOWER `identity.version` than the installed generation's (#1861). Only an
 *  exact `X.Y.Z` on both sides is ordered — the same field and rule the server's catalog choice
 *  uses — so anything else is never "older" and keeps the digest rule. */
export function olderThanInstalled(catalog: PluginManifest | undefined, installed: PluginManifest | undefined): boolean {
  const a = exactVersion(catalog?.identity.version);
  const b = exactVersion(installed?.identity.version);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return lower(a[i], b[i]);
  return false;
}

/** THE update rule, shared by `versionsOf`, the roster's Update action and setup's `?update=1`
 *  (#1741, #1861): an installable catalog entry whose recipe is not the active generation's, and
 *  is not an older version than it. Going back is Roll back / a kept version's Enable, never an
 *  offered "update". */
export function updateEligible(entry: CatalogEntry | undefined, active: PluginGeneration | undefined): boolean {
  return (
    !!entry &&
    entry.installable !== false &&
    !!active &&
    entry.digest !== active.review.recipe_digest &&
    !olderThanInstalled(entry.manifest, active.review.entry.manifest)
  );
}

/** The installer half of the matrix (3–5, 7), or null when it has nothing to say. */
function installStatus(id: string, data: PluginCatalog | null): Status | null {
  const { row, candidate, active, entry, operation } = installer(id, data);
  if (operation) {
    return status(3, "settingUp", "deg", {
      label: t("agents.status.action.viewOperation"),
      to: setupPath({ operation: operation.id }),
    });
  }
  if (row && row.enabled === false && (!candidate || row.candidate === row.active)) {
    // The way back is setup's one-button Turn on for that generation (#1408 matrix row 4, #2619).
    return status(
      4,
      "disabled",
      "idle",
      candidate ? { label: t("agents.status.action.enable"), to: setupPath({ plugin: id, generation: candidate.id }) } : null,
    );
  }
  if (row && candidate && (!row.enabled || row.candidate !== row.active)) {
    // Finish setup (#2619) reopens the one bar on that copy: check it, then turn it on.
    return status(5, "needsSetup", "deg", {
      label: t("agents.status.action.finishSetup"),
      to: setupPath({ plugin: id, generation: candidate.id }),
    });
  }
  if (row && !candidate && !row.enabled) {
    return status(5, "needsSetup", "deg", { label: t("agents.status.action.setUp"), to: setupPath({ plugin: id }) });
  }
  if (updateEligible(entry, active)) {
    // One click (#1741): the setup flow opens on the one-confirmation update for this agent.
    return status(7, "updateAvailable", "deg", {
      label: t("agents.status.action.update"),
      to: setupPath({ plugin: id, update: "1" }),
    });
  }
  return null;
}

/** The catalog entry a leftover copy is stale against (#1852): the installable entry for its
 *  agent, when its recipe is no longer the one this copy was installed from (the same comparison
 *  as "Update available") and the copy was never enabled. A copy that was once active is a kept
 *  version — a deliberate Roll back choice, not a leftover. Null when the copy is current, local
 *  (it has no catalog relation), was once enabled, or the catalog is not known. */
export function staleAgainst(
  review: PluginReview | null | undefined,
  generation: string | null | undefined,
  data: PluginCatalog | null,
) {
  if (!review || !generation || review.source === "local" || !data) return null;
  const kept = data.operations.some(
    (o) => o.plugin_id === review.plugin_id && o.kind === "activate" && o.state === "complete" && o.generation_id === generation,
  );
  const entry = data.catalog.find((c) => c.manifest.identity.id === review.plugin_id);
  return !kept && entry && entry.installable !== false && entry.digest !== review.recipe_digest ? entry : null;
}

/** One LIVE engine's status. */
export function engineStatus(e: EngineInfo, data: PluginCatalog | null): Status {
  if (!isActive(e)) {
    return status(
      2,
      "retiring",
      "idle",
      null,
      e.status_reason || t("agents.status.reason.retiring"),
    );
  }
  const install = installStatus(e.id, data);
  if (install && install.rank < 6) return install;
  if (!e.present) {
    return e.runtime === "api"
      ? status(6, "unavailable", "deg", null, e.api?.unavailable_reason ?? t("agents.status.reason.notReady"))
      : status(6, "notInstalled", "deg", null, t("agents.status.reason.noBinary"));
  }
  return install ?? status(READY_RANK, "ready", "up");
}

/** An agent the installer knows but the live roster does not (saved, disabled, mid-setup). */
export function savedStatus(id: string, data: PluginCatalog | null): Status {
  return (
    installStatus(id, data) ??
    status(5, "needsSetup", "deg", { label: t("agents.status.action.setUp"), to: setupPath({ plugin: id }) })
  );
}

/** An invalid manifest's status. Its word is a getter, read in the UI language at each use. */
export const PROBLEM_STATUS: Status = {
  rank: 1,
  get word() {
    return WORDS.invalid();
  },
  marker: englishText("status.invalid"),
  tone: "down",
  action: null,
  reason: null,
};

export interface Mode {
  engine: EngineInfo;
  /** TERMINAL / API / CHAT — what kind of session this mode starts. */
  label: string;
  status: Status;
}

export type RosterRow =
  | { kind: "agent"; id: string; label: string; modes: Mode[]; status: Status }
  | { kind: "saved"; id: string; label: string; status: Status }
  | { kind: "problem"; id: string; label: string; problem: EngineProblem; status: Status };

const modeLabel = (e: EngineInfo) =>
  e.runtime === "pty"
    ? t("agents.mode.terminal")
    : e.runtime === "api"
      ? t("agents.mode.api")
      : e.runtime === "chat"
        ? t("agents.mode.chat")
        : e.runtime;

/** The directory name of an invalid manifest, from the path the loader reported. */
export function problemName(source: string): string {
  const parts = source.split("/").filter(Boolean);
  const i = parts.lastIndexOf("plugin.toml");
  return i > 0 ? parts[i - 1] : source;
}

/** The roster as rows: one per CLI. An API client whose source is in the roster becomes a mode
 *  of the source's row; one whose source is not keeps a row of its own, so a removed source can
 *  never hide it. A row's status is its WORST mode's (never an aggregate word). */
export function buildRows(
  engines: readonly EngineInfo[],
  problems: readonly EngineProblem[],
  data: PluginCatalog | null,
): RosterRow[] {
  const ids = new Set(engines.map((e) => e.id));
  const grouped = (e: EngineInfo) =>
    e.runtime === "api" && !!e.api?.source && e.api.source !== e.id && ids.has(e.api.source);
  const rows: RosterRow[] = [];
  const byId = new Map<string, Extract<RosterRow, { kind: "agent" }>>();
  for (const e of engines) {
    if (grouped(e)) continue;
    const row = {
      kind: "agent" as const,
      id: e.id,
      label: e.label,
      modes: [{ engine: e, label: modeLabel(e), status: engineStatus(e, data) }],
      status: engineStatus(e, data),
    };
    byId.set(e.id, row);
    rows.push(row);
  }
  for (const e of engines) {
    if (!grouped(e)) continue;
    const host = byId.get(e.api!.source)!;
    const mode = { engine: e, label: modeLabel(e), status: engineStatus(e, data) };
    host.modes.push(mode);
    if (mode.status.rank < host.status.rank) host.status = mode.status;
  }
  const saved = new Set(data?.plugins.map((p) => p.id) ?? []);
  for (const id of saved) {
    if (ids.has(id)) continue;
    const { row, candidate, entry } = installer(id, data);
    const manifest = candidate?.review.entry.manifest ?? entry?.manifest;
    rows.push({
      kind: "saved",
      id,
      label: manifest?.identity.label ?? id,
      status: row?.error ? status(5, "needsSetup", "deg", null, row.error) : savedStatus(id, data),
    });
  }
  for (const p of problems) {
    rows.push({ kind: "problem", id: `problem:${p.source}`, label: problemName(p.source), problem: p, status: PROBLEM_STATUS });
  }
  return rows;
}

/** Catalog agents that are neither live nor saved: the "Also in the catalog" line, never rows. */
export function catalogOnly(engines: readonly EngineInfo[], data: PluginCatalog | null) {
  const taken = new Set([...engines.map((e) => e.id), ...(data?.plugins.map((p) => p.id) ?? [])]);
  return (data?.catalog ?? []).filter(
    (c) => !taken.has(c.manifest.identity.id) && c.installable !== false && !c.manifest.api,
  );
}

export type RosterFilter = "All" | "Ready" | "Needs attention";

export const needsAttention = (row: RosterRow) => row.status.rank < READY_RANK;

export function rowMatches(row: RosterRow, query: string, filter: RosterFilter): boolean {
  const q = query.trim().toLowerCase();
  const hay = [row.label, row.id, ...(row.kind === "agent" ? row.modes.map((m) => `${m.engine.id} ${m.engine.label}`) : [])]
    .join(" ")
    .toLowerCase();
  if (q && !hay.includes(q)) return false;
  if (filter === "Ready") return row.status.rank === READY_RANK;
  if (filter === "Needs attention") return needsAttention(row);
  return true;
}

// --- versions (#1741) -----------------------------------------------------------------------------

/** The version a manifest installs: its pinned package version, else its identity's. */
export function manifestVersion(m: PluginManifest | undefined): string | null {
  return m?.install?.version ?? m?.identity.version ?? null;
}

/** Stable JSON for comparing manifest sections: object keys sorted at every depth. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Operator-facing names for the manifest sections a setup-only update can change, read in the
 *  UI language at use. `product` is the brand's name. */
const SECTION_LABEL: Record<string, (product: string) => string> = {
  tools: (product) => t("agents.setupChange.tools", { product }),
  memory: () => t("agents.setupChange.memory"),
  models: () => t("agents.setupChange.models"),
  capabilities: () => t("agents.setupChange.capabilities"),
  binary: () => t("agents.setupChange.binary"),
  session_id: () => t("agents.setupChange.sessionId"),
  signin: () => t("agents.setupChange.signin"),
  display: () => t("agents.setupChange.display"),
  unattended: () => t("agents.setupChange.unattended"),
  install: () => t("agents.setupChange.install"),
};

/** A SETUP-ONLY update: the catalog entry is an update for the active generation
 *  (`updateEligible`) but pins the SAME version — BattleLab changed how it installs, launches or
 *  wires the agent, not the agent's program. Returns what changed, in operator words (sorted;
 *  "download recipe" when only the artifacts moved), or null when this is not a setup-only update. */
export function setupChanges(
  entry: CatalogEntry | undefined,
  active: PluginGeneration | undefined,
  product: string = STOCK_BRAND.name,
): string[] | null {
  if (!entry || !active || !updateEligible(entry, active)) return null;
  const now = active.review.entry.manifest;
  if (manifestVersion(entry.manifest) !== manifestVersion(now)) return null;
  const a = now as unknown as Record<string, unknown>;
  const b = entry.manifest as unknown as Record<string, unknown>;
  const changed = [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((k) => k !== "identity" && stable(a[k]) !== stable(b[k]))
    .map((k) => (Object.prototype.hasOwnProperty.call(SECTION_LABEL, k) ? SECTION_LABEL[k](product) : k.replace(/_/g, " ")))
    .sort();
  return changed.length ? changed : [t("agents.setupChange.download")];
}

export interface Versions {
  /** The active generation's version, or null when the installer manages nothing active. */
  installed: string | null;
  /** The catalog's version when it is an update for the active one (`updateEligible`), else null. */
  available: string | null;
  /** The update keeps the version and changes only BattleLab's setup for the agent
   *  (`setupChanges`): what it changes, else null. */
  setupOnly: string[] | null;
  /** The generation that was active before this one, still verified: what Roll back activates. */
  previous: { id: string; version: string | null } | null;
  /** When older history cannot say which generation came before (#1741): the kept, verified
   *  generations to choose from instead — each through its own Enable step, never one click. */
  undetermined: { id: string; version: string | null }[];
  /** The active generation came from an unattended update (#1994): it passed only the offline
   *  checks, at `checkedAt` (epoch seconds). Null for an operator's own (fully verified) install. */
  automatic: { checkedAt: number } | null;
}

/** `installed → available` and the rollback target, read from `/api/plugins` alone (#1741): the
 *  catalog entry and the active generation's review on one side, completed `activate` operations
 *  (durable, never pruned) for which generation was active before. */
export function versionsOf(id: string, data: PluginCatalog | null, product: string = STOCK_BRAND.name): Versions {
  const { row, active, entry } = installer(id, data);
  const installed = manifestVersion(active?.review.entry.manifest);
  const available = updateEligible(entry, active) ? manifestVersion(entry?.manifest) : null;
  const setupOnly = setupChanges(entry, active, product);
  let previous: Versions["previous"] = null;
  let undetermined: Versions["undetermined"] = [];
  if (row?.enabled && active) {
    // THE rule (#1741, Hermes 7308/7312/7319, §3b strictly safer) — the immediate predecessor of
    // the active generation is:
    //  1. if any earlier activation carries a commit `sequence`: the highest one. Sequenced records
    //     always postdate unsequenced ones, so legacy rows below it cannot matter and are ignored;
    //  2. only if none does: the newest by whole-second time — ambiguous exactly when that TOP
    //     timestamp is shared by another generation (ties further down are irrelevant);
    //  3. ambiguous ⇒ no one-click Roll back; the operator chooses a kept version instead.
    const history = (data?.operations ?? []).filter(
      (o) => o.plugin_id === id && o.kind === "activate" && o.state === "complete" && o.generation_id && o.generation_id !== active.id,
    );
    const sequenced = history.filter((o) => o.sequence != null);
    let before: string | null | undefined;
    if (sequenced.length > 0) {
      before = sequenced.reduce((x, y) => ((y.sequence ?? 0) > (x.sequence ?? 0) ? y : x)).generation_id;
    } else if (history.length > 0) {
      const top = Math.max(...history.map((o) => o.updated_at));
      const atTop = new Set(history.filter((o) => o.updated_at === top).map((o) => o.generation_id));
      if (atTop.size === 1) {
        before = [...atTop][0];
      } else {
        undetermined = (row.generations ?? [])
          .filter((g) => g.id !== active.id && verifiedGeneration(g))
          .map((g) => ({ id: g.id, version: manifestVersion(g.review.entry.manifest) }));
      }
    }
    const gen = row.generations?.find((g) => g.id === before);
    if (gen && verifiedGeneration(gen)) {
      previous = { id: gen.id, version: manifestVersion(gen.review.entry.manifest) };
    }
  }
  const automatic = active?.verification?.scope === "offline" ? { checkedAt: active.verification.checked_at } : null;
  return { installed, available, setupOnly, previous, undetermined, automatic };
}
