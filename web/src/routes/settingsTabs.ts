/** Settings sections (#956): the single source of truth for what Settings contains, how it is
 *  grouped, and the URL each page lives at. The desktop sidebar and the phone index both render
 *  from this list, so adding a page is one entry here plus its body in Settings.tsx.
 *
 *  `/settings/:section` is the one canonical deep-link form. Every in-app link and every e2e
 *  spec builds it with `settingsPath()` rather than a string literal, so the next rename is a
 *  one-line change. Lives outside Settings.tsx so non-component exports don't break fast refresh
 *  (and so e2e specs can import it without pulling in React). */

// Not `runtime`: e2e specs import this module outside Vite (see `translate.ts`).
import { tOr } from "../lib/i18n/translate";
import { PROJECTS_FOLDERS_PATH, PROJECTS_PATH } from "../lib/routes";
import english from "../locales/en/settings.json" with { type: "json" };

const tr = (id: string): string => tOr(english, id);

export const SETTINGS_PATH = "/settings";

export const SETTINGS_GROUPS = [
  { id: "general", get label() { return tr("settings.tabs.group.general"); } },
  { id: "appearance", get label() { return tr("settings.tabs.group.appearance"); } },
  { id: "ai", get label() { return tr("settings.tabs.group.ai"); } },
  { id: "agents", get label() { return tr("settings.tabs.group.agents"); } },
  { id: "system", get label() { return tr("settings.tabs.group.system"); } },
  { id: "about", get label() { return tr("settings.tabs.group.about"); } },
] as const;

export type SettingsGroupId = (typeof SETTINGS_GROUPS)[number]["id"];

export const SETTINGS_SECTIONS = [
  // The operator's avatar (#1931): shown beside their messages and to API-link visitors.
  { id: "profile", get label() { return tr("settings.tabs.section.profile"); }, group: "general" },
  // The product's own name, logo, colours and links (#2551 W2): white-label edition only.
  { id: "brand", get label() { return tr("settings.tabs.section.brand"); }, group: "general" },
  { id: "session-defaults", get label() { return tr("settings.tabs.section.sessionDefaults"); }, group: "general" },
  // APPEARANCE (#1494): split by WHAT is being styled. Interface keeps the `appearance` id so
  // every existing `/settings/appearance` link (Opening links, bookmarks) still lands on it.
  { id: "appearance", get label() { return tr("settings.tabs.section.appearance"); }, group: "appearance" },
  { id: "terminal-appearance", get label() { return tr("settings.tabs.section.terminalAppearance"); }, group: "appearance" },
  { id: "api-appearance", get label() { return tr("settings.tabs.section.apiAppearance"); }, group: "appearance" },
  { id: "ai-endpoint", get label() { return tr("settings.tabs.section.aiEndpoint"); }, group: "ai" },
  { id: "ai-session-review", get label() { return tr("settings.tabs.section.aiSessionReview"); }, group: "ai" },
  { id: "ai-auto-sort", get label() { return tr("settings.tabs.section.aiAutoSort"); }, group: "ai" },
  // Session clusters (#1997): HQ groups each project's sessions by topic.
  { id: "ai-clusters", get label() { return tr("settings.tabs.section.aiClusters"); }, group: "ai" },
  // One HQ home (#2037): its conversations, missions, calls and connected services.
  { id: "ai-hq", get label() { return tr("settings.tabs.section.aiHq"); }, group: "ai" },
  { id: "ai-prompts", get label() { return tr("settings.tabs.section.aiPrompts"); }, group: "ai" },
  { id: "ai-activity", get label() { return tr("settings.tabs.section.aiActivity"); }, group: "ai" },
  // AGENTS (#853 P4, #1128): the roster keeps the `/settings/agents` URL it had as "Agents &
  // usage"; each agent's own page is `/settings/agents/<id>` (`agentPath`), not a registry entry.
  { id: "agents", get label() { return tr("settings.tabs.section.agents"); }, group: "agents" },
  { id: "agents-defaults", get label() { return tr("settings.tabs.section.agentsDefaults"); }, group: "agents" },
  { id: "security", get label() { return tr("settings.tabs.section.security"); }, group: "system" },
  // Public share links (#1404 P4): list and revoke every live link.
  { id: "sharing", get label() { return tr("settings.tabs.section.sharing"); }, group: "system" },
  // Federation (#1246 P2): pair with another BattleLab, list, rename and revoke peers.
  { id: "peers", get label() { return tr("settings.tabs.section.peers"); }, group: "system" },
  // Artifacts (#1932): the global switch, the limits and the store's usage.
  { id: "artifacts", get label() { return tr("settings.tabs.section.artifacts"); }, group: "system" },
  { id: "updates", get label() { return tr("settings.tabs.section.updates"); }, group: "system" },
  { id: "analytics", get label() { return tr("settings.tabs.section.analytics"); }, group: "system" },
  { id: "system", get label() { return tr("settings.tabs.section.system"); }, group: "system" },
  { id: "resources", get label() { return tr("settings.tabs.section.resources"); }, group: "system" },
  { id: "maintenance", get label() { return tr("settings.tabs.section.maintenance"); }, group: "system" },
  { id: "about", get label() { return tr("settings.tabs.section.about"); }, group: "about" },
] as const satisfies readonly {
  id: string;
  label: string;
  group: SettingsGroupId;
}[];

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]["id"];
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/** Where `/settings` lands. Named, not "the first entry": Appearance moved out of General into
 *  its own group (#1494), and the landing page should not move with it. */
export const DEFAULT_SETTINGS_SECTION: SettingsSectionId = "appearance";

/** Sections only one edition has (#2551 W2). Their page still answers a deep link in the other
 *  edition, saying why there is nothing to change; the nav just doesn't offer them. */
const EDITION_ONLY: Partial<Record<SettingsSectionId, string>> = { brand: "whitelabel" };

export function sectionInEdition(id: SettingsSectionId, edition: string | undefined): boolean {
  const only = EDITION_ONLY[id];
  return only === undefined || only === edition;
}

export function isSettingsSection(
  id: string | undefined,
): id is SettingsSectionId {
  return SETTINGS_SECTIONS.some((s) => s.id === id);
}

export function settingsSection(id: SettingsSectionId): SettingsSection {
  return SETTINGS_SECTIONS.find((s) => s.id === id)!;
}

export function settingsGroup(id: SettingsGroupId) {
  return SETTINGS_GROUPS.find((g) => g.id === id)!;
}

/** Sections whose URL is not simply `/settings/<id>`. Defaults lives UNDER the roster
 *  (`/settings/agents/defaults`), beside each agent's own page. */
const SECTION_PATHS: Partial<Record<SettingsSectionId, string>> = {
  "agents-defaults": `${SETTINGS_PATH}/agents/defaults`,
};

/** The URL of a section, or of the Settings root (`/settings`) when none is given. `hash` may be
 *  passed with or without its leading `#`. */
const HQ_LEGACY_ANCHORS = {
  "ai-mission-control": "orch-h",
  "ai-hq-calls": "hq-calls",
  "ai-hq-connectors": "hq-connectors",
} as const;
type LegacyHqSection = keyof typeof HQ_LEGACY_ANCHORS;

export function settingsPath(id?: SettingsSectionId | LegacyHqSection, hash?: string): string {
  if (id && Object.hasOwn(HQ_LEGACY_ANCHORS, id)) {
    return settingsPath("ai-hq", hash || HQ_LEGACY_ANCHORS[id as LegacyHqSection]);
  }
  const base = id
    ? (SECTION_PATHS[id as SettingsSectionId] ?? `${SETTINGS_PATH}/${id}`)
    : SETTINGS_PATH;
  if (!hash) return base;
  return `${base}${hash.startsWith("#") ? hash : `#${hash}`}`;
}

/** The second segment under `/settings/agents/` that is the Defaults page, not an agent id. */
export const AGENT_DEFAULTS_SEGMENT = "defaults";

/** One agent's own page (#853 P4): `/settings/agents/<id>`. */
export function agentPath(engineId: string): string {
  return `${SETTINGS_PATH}/agents/${encodeURIComponent(engineId)}`;
}

/** The hash that deep-links one prompt row on the Prompts page: `#prompt-<id>`. */
export const PROMPT_HASH_PREFIX = "#prompt-";

/** Link to one prompt in the catalog — what the "edit it in Prompts" links in the feature
 *  pages point at. */
export function promptPath(promptId: string): string {
  return settingsPath("ai-prompts", `${PROMPT_HASH_PREFIX}${promptId}`);
}

/** Where a pre-#956 section id lives now, or `null` when `id` is not a legacy id.
 *
 *  `ai-review` was the whole AI tab. Most links into it were about the endpoint, so that is where
 *  it lands — except a `#prompt-<id>` deep link, which keeps pointing at the prompt it named. */
export function legacySettingsTarget(
  id: string | undefined,
  hash: string,
): string | null {
  // Settings → Projects moved to HQ → Projects (#2143). Its two discovery cards' anchors land on the
  // index's Folders & discovery tab; anything else on the index itself.
  if (id === "projects") {
    return hash === "#discovery-h" || hash === "#overview-h" ? PROJECTS_FOLDERS_PATH : PROJECTS_PATH;
  }
  if (id && Object.hasOwn(HQ_LEGACY_ANCHORS, id)) {
    return settingsPath(id as LegacyHqSection, hash);
  }
  if (id === "appearance" && (hash === "#hq-contact" || hash === "#hq-contact-h")) {
    return settingsPath("ai-hq", hash);
  }
  if (id !== "ai-review") return null;
  return hash.startsWith(PROMPT_HASH_PREFIX)
    ? settingsPath("ai-prompts", hash)
    : settingsPath("ai-endpoint");
}
