/** The language sweep over Settings, which L1's fourth extraction moved into catalogs (#2614,
 *  #2814), on mobile 390 and desktop 1280: every section whose copy is now in the `settings`,
 *  `appearance`, `aiEndpoint`, `aiSettings`, `maintenance`, `updates`, `links`, `agents`,
 *  `hqSettings` and `hqCalls` namespaces.
 *
 *  - In the `en-XA` pseudo-locale (every message bracketed, about 40 % longer) no copy reads plain
 *    English: what does is text no catalog holds. Data (names, versions, paths) is ignored by
 *    pattern.
 *  - In `en-XA` and in German nothing is cut or spills out of its box.
 *
 *  The server is mocked: every API answers an empty object unless a section needs more. */
import { expect, test, type Page } from "@playwright/test";

import { settingsPath, type SettingsSectionId } from "../src/routes/settingsTabs";
import { findOverflow, findUntranslated, usePseudoLocale } from "./i18nSweep";
import { mockRoster } from "./roster";

/** What the sweep may show untranslated, and why:
 *  - the agents' names and ids, from their manifests;
 *  - the HQ contacts' names and regions, from the server's roster;
 *  - the names of third-party colour schemes and fonts, and the product's own scheme: proper
 *    names, the same in every language;
 *  - each language's own name in the language picker (an endonym);
 *  - the terminal scheme cards' sample CLI output and glyph specimen, which are data;
 *  - the API look's code preview: its CSS, and the code block's language and Copy button, which
 *    sit in `structured/CodeBlock.tsx`, a module the public viewer reaches, so it keeps its
 *    English until the viewers get their own runtime (#2614 phase 11);
 *  - the update channels' names (`stable`, `main`) and the host's OS name, which are data;
 *  - the licence's SPDX id and the two halves of the contact address (About);
 *  - the resource groups' systemd unit names;
 *  - sizes with units, which the formatting PR moves (`fmtBytes`). */
const NOW = Math.floor(Date.now() / 1000);

const DATA = [
  /^Claude( Code)?$/,
  /^(Codex|OpenCode( 2)?|Gemini( CLI)?|Antigravity|GitHub Copilot CLI|Kimi Code|Shell|API agent)$/,
  /^(claude|opencode2?|codex|gemini|copilot|antigravity|kimi|apichat|shell)$/,
  /^General [\p{L} ]+$/u,
  /^(Asia|Europe|Russia|US|Africa|South America|Romania)$/,
  /^(BattleLab|Solarized|Gruvbox|Catppuccin|One|GitHub|Dracula|Nord|Tokyo Night)$/,
  /^(JetBrains Mono|Fira Code|Cascadia Mono|SF Mono|Roboto Mono|IBM Plex Mono|Source Code Pro|Menlo|Consolas)$/,
  /^(English|Deutsch)$/,
  /^[┌│└]/,
  /^(~\/app|\$ npm|✓ \d+ passed|✗ \d+ failed)/,
  /^--[\w-]+:/,
  /^(css|copy|copied)$/,
  /^(stable|main|Linux)$/,
  /^AGPL-3\.0-or-later$/,
  /^(contact|superstatus\.io)$/,
  /^[\w.-]+\.(scope|slice)$/,
  /^[\d.]+ ?(B|KB|MB|GB|kB|KiB|MiB|GiB)$/,
];

/** The scheme cards' sample lines are cut at the card's edge by design (a thumbnail of a
 *  terminal), in every language alike: not a translation's overflow. */
const SAMPLE = /^(~\/app|\$ npm|✓ \d+ passed|✗ \d+ failed|[┌│└])/;
const overflow = async (page: Page) => (await findOverflow(page)).filter((o) => !SAMPLE.test(o.text.trim()));

const VALUES = {
  console_tasks: 4096,
  api_tasks: 4096,
  library_threads: 8,
  api_memory_gib: 8,
  max_sessions: 28,
  session_reserved_automations: 1,
  mission_steps: 2,
};
const RESOURCES = {
  settings: {
    values: VALUES,
    recommended: VALUES,
    bounds: {
      console_tasks: { min: 256, max: 16384 },
      api_tasks: { min: 256, max: 16384 },
      library_threads: { min: 1, max: 64 },
      api_memory_gib: { min: 1, max: 1024 },
      max_sessions: { min: 1, max: 256 },
      session_reserved_automations: { min: 1, max: 256 },
      mission_steps: { min: 1, max: 256 },
    },
    sources: Object.fromEntries(Object.keys(VALUES).map((k) => [k, "recommended"])),
    console_tasks_max: "4096",
    capacity: {
      memory_bytes: 32 * 1024 ** 3,
      cpus: 8,
      reserved_bytes: 3.2 * 1024 ** 3,
      by_memory: 28,
      by_cpu: 48,
      limited_by: "memory",
      recommended: 28,
    },
    running: 3,
    library_overrides: [],
    notice: null,
  },
  usage: {
    observed_at: NOW,
    console_containment: "verified",
    truncated: false,
    error: null,
    groups: [
      {
        unit: "as-fixture-shared.scope",
        kind: "console",
        own: { group: "as-fixture-shared.scope", current: 100, maximum: 4096, unlimited: false, denied: 7 },
        ancestors: [
          { group: "shared-parent.slice", current: 1980, maximum: 2048, unlimited: false, denied: 18 },
        ],
        severity: "critical",
        pressure: 1980 / 2048,
        headroom: 68,
        incomplete: false,
      },
    ],
  },
};

async function instance(page: Page, lang: "en" | "de") {
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        new_session_engines: [],
        terminal_backend: "ws",
        auth_mode: "single-user",
        username: "ada",
        two_factor_enabled: false,
        overview_expanded: [],
        projects_hidden: [],
        onboarded: true,
        agent_defaults: { default_engine: "claude", bypass: false },
        ui_language: lang,
        clusters: { enabled: false, agent_tool: true, interval_minutes: 30, configured: true },
      },
    }),
  );
  await mockRoster(page);
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({ json: { sessions: [], next_offset: null, total: 0, facets: { projects: [], engines: [] } } }),
  );
  await page.route(/\/api\/projects(\?.*)?$/, (r) => r.fulfill({ json: { projects: [] } }));
  await page.route(/\/api\/folders(\?.*)?$/, (r) => r.fulfill({ json: { folders: [] } }));
  await page.route("**/api/system", (r) => r.fulfill({ json: { os: "Linux", cpus: 8, python: "3.11" } }));
  await page.route("**/api/system/resources*", (r) => r.fulfill({ json: RESOURCES }));
  await page.route(/\/api\/clusters(\?.*)?$/, (r) =>
    r.fulfill({
      json: {
        clusters: [],
        sweeps: {},
        unreadable: false,
        settings: { enabled: false, agent_tool: true, interval_minutes: 30, configured: true },
      },
    }),
  );
  await page.route("**/api/artifacts/settings", (r) =>
    r.fulfill({
      json: {
        enabled: true,
        artifacts: 12,
        public: 2,
        bytes: 48 * 1024 * 1024,
        caps: { revision_bytes: 50 * 1024 * 1024, revision_files: 2000, revisions: 20, total_bytes: 2 * 1024 ** 3 },
      },
    }),
  );
  await page.route("**/api/pulse/notifications**", (r) =>
    r.fulfill({ json: { notifications: [], unread: 0, uncertain: 0, settled: [] } }),
  );
}

/** The sections whose copy is in catalogs: batch 4, batch 5 (the agents, the HQ settings, AI
 *  activity), then batch 6 (Brand, Sharing, Peers, Artifacts). */
const SECTIONS: SettingsSectionId[] = [
  "profile",
  "brand",
  "appearance",
  "terminal-appearance",
  "api-appearance",
  "session-defaults",
  "ai-endpoint",
  "ai-session-review",
  "ai-auto-sort",
  "ai-clusters",
  "ai-prompts",
  "ai-hq",
  "ai-activity",
  "agents",
  "agents-defaults",
  "security",
  "sharing",
  "peers",
  "artifacts",
  "updates",
  "analytics",
  "system",
  "resources",
  "maintenance",
  "about",
];

for (const id of SECTIONS) {
  test(`Settings → ${id}: in en-XA every message comes from a catalog and nothing is cut`, async ({ page }) => {
    await usePseudoLocale(page);
    await instance(page, "en");
    await page.goto(settingsPath(id));
    await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
    await expect(page.locator("h1").first()).toBeVisible();
    await page.waitForTimeout(500);
    expect(await findUntranslated(page, "body", DATA), "plain English on screen").toEqual([]);
    expect(await overflow(page), "cut or spilling text").toEqual([]);
  });

  test(`Settings → ${id}: in German nothing is cut`, async ({ page }) => {
    await instance(page, "de");
    await page.goto(settingsPath(id));
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await expect(page.locator("h1").first()).toBeVisible();
    await page.waitForTimeout(500);
    expect(await overflow(page), "cut or spilling text").toEqual([]);
  });
}
