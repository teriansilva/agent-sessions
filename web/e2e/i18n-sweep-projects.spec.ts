/** The language sweep over Projects and MCP servers, which L1's ninth extraction moved into
 *  catalogs (#2614), on mobile 390 and desktop 1280: HQ → Projects and its Folders tab, one
 *  project's page on each of its four tabs (General, Session defaults, Playbook, Memory &
 *  equipment), the New project wizard's one screen, Library → MCP servers, one MCP server on each of
 *  its four tabs (Overview, Projects, Settings, Activity) and the MCP setup wizard's first step (the
 *  `projects`, `projectSettings`, `newProject`, `projectPlaybook`, `mcp`, `mcpWizard` and
 *  `mcpModel` namespaces).
 *
 *  - In the `en-XA` pseudo-locale (every message bracketed, about 40 % longer) no copy reads plain
 *    English: what does is text no catalog holds. Data is ignored by pattern.
 *  - In `en-XA` and in German nothing is cut or spills out of its box.
 *
 *  The MCP API is `mcpFixture.ts`'s stand-in with its three seeded servers, and its projects are
 *  the fixture's. The rest answers an empty object unless a screen reads it; the project and
 *  playbook answers are the shapes `projects-settings.spec.ts` and `projects-playbook.spec.ts`
 *  mock (copied: a spec file can't be imported without registering its tests). Not swept: the
 *  steps after New project's Create and after the MCP wizard's first step (each needs a write
 *  first), and the rows of a project's MCP section, which the fake's list read doesn't carry
 *  (`?project=` answers no per-project row), so the Memory tab shows that section's empty state. */
import { expect, test, type Page } from "@playwright/test";

import {
  MCP_NEW_PATH,
  MCP_PATH,
  NEW_PROJECT_PATH,
  PROJECTS_FOLDERS_PATH,
  PROJECTS_PATH,
  mcpServerPath,
  projectPath,
  type ProjectTab,
} from "../src/lib/routes";
import { findOverflow, findUntranslated, usePseudoLocale } from "./i18nSweep";
import { NOW, PROJECTS as MCP_PROJECTS, TOOLS, mockMcp, seededFake } from "./mcpFixture";
import { CONFIG } from "./mission-directions";
import { mockRoster, ROSTER } from "./roster";

// --- Projects (the shapes of `projects-settings.spec.ts`), over the MCP fixture's projects --------

const [ATLAS, BETA, CEDAR] = MCP_PROJECTS;
const PID = ATLAS.id;
const HANDLES = "Payments, invoices and the Atlas deploys.";
const LEARNED = [{ id: "l-1", about: "Release notes", at: NOW - 3 * 86_400 }];
const entity = (p: (typeof MCP_PROJECTS)[number], over: Record<string, unknown> = {}) => ({
  ...p,
  folders: [`/home/u/${p.name.toLowerCase()}`],
  default_folder: `/home/u/${p.name.toLowerCase()}`,
  archived: false,
  created_at: 0,
  session_count: 0,
  ...over,
});
const ENTITIES = [
  entity(ATLAS, {
    folders: ["/home/u/atlas", "/home/u/atlas-docs"],
    session_count: 3,
    handles: HANDLES,
    learned: LEARNED,
  }),
  entity(BETA, { session_count: 1, launch_defaults: { engine: "codex", bypass: false } }),
  entity(CEDAR),
  entity({ id: "p_dorado", name: "Dorado", color: "#64748b" }, { archived: true }),
];
const FOLDERS = ["/home/u/atlas", "/home/u/atlas-docs", "/home/u/beta", "/home/u/loose"].map((cwd) => ({ cwd, label: cwd }));
const MEMORY_ROWS = [
  { id: PID, name: ATLAS.name, color: "", enabled: true, notes: 4, pending: 1, quarantined: 0, last_write: NOW },
  { id: BETA.id, name: BETA.name, color: "", enabled: false, notes: 0, pending: 0, quarantined: 0, last_write: null },
];

// --- A playbook (the shapes of `projects-playbook.spec.ts`), applied on Beta, none on Atlas ------

const REV = "a".repeat(64);
const CARD = {
  id: "ship-it",
  name: "Ship it",
  ok: true,
  error: null,
  source: "bundled",
  editable: false,
  revision: REV,
  default: false,
  version: "1.2.0",
  summary: "Plan, build, review and land a change.",
  flows: [{ id: "main", title: "Main", steps: [{ id: "plan", title: "Plan", actor: { kind: "operator" } }] }],
};
const DETAIL = {
  ...CARD,
  recovery_total: 0,
  files: {},
  documents: { "playbook.toml": { format: 2, variables: [{ name: "DEPLOY_HOST", type: "text", default: "box" }] } },
};
const FLEET = {
  playbook_id: CARD.id,
  revision: REV,
  projects: [{ project_id: BETA.id, deployment_id: "d-1", state: "applied", revision: REV, update_available: false }],
};

// --- MCP servers (`mcpFixture.ts`'s seeded fake: tracker, files, errors) --------------------------

/** Built once: the sweep only reads, so nothing changes it between tests, and its ids stay the
 *  paths' ids. */
const FAKE = seededFake();
const TRACKER = FAKE.servers[0];

// --- What may show untranslated ---------------------------------------------------------------------

const rawEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const escape = (s: string) => rawEscape(s.trim());
const exactly = (s: string) => new RegExp(`^${escape(s)}$`);
/** One or more of these data strings, joined the way a source line joins them (`a · b`). */
const joined = (items: string[]) => {
  const one = `(?:${[...new Set(items.map((s) => s.trim()).filter(Boolean))].map(escape).join("|")})`;
  return new RegExp(`^${one}(?:\\s*·\\s*${one})*\\s*·?$`);
};

type RosterRow = { id: string; label?: string; display?: { name?: string; badge?: string } };
const AGENT_NAMES = [
  ...new Set(
    (ROSTER.engines as RosterRow[]).flatMap((e) => [e.id, e.label ?? "", e.display?.name ?? "", e.display?.badge ?? ""]),
  ),
].filter((s) => /[A-Za-z]{2}/.test(s));

const hostOf = (url: string) => new URL(url).host;
/** The fake's data as the pages show it: each server's name and label, its source (URL and host,
 *  or package and version), its settings' keys, variables and prefixes, the shared variables'
 *  names, the tools a check listed and each check step's evidence. Never a field the pages word
 *  themselves (a step id, an outcome): those must come from a catalog. */
const MCP_DATA = [
  ...FAKE.servers.flatMap((s) => [
    s.name,
    s.label,
    ...(s.source.kind === "remote"
      ? [s.source.url, hostOf(s.source.url)]
      : [s.source.package, s.source.version, `${s.source.package} ${s.source.version}`]),
    ...s.settings.flatMap((x) => [x.key, ...(x.kind === "plain" ? [x.value] : [x.variable]), ...(x.kind === "credential" ? [x.prefix] : [])]),
  ]),
  ...FAKE.variables.map((v) => v.name),
  ...FAKE.checks.flatMap((c) => c.steps.map((x) => x.detail)),
  ...TOOLS,
].filter((s) => /[A-Za-z]{2}/.test(s));

/** What the sweep may show untranslated, and why:
 *  - the projects' names, folders (shortened to `~/…`), what a project handles and the topic HQ
 *    learned for it: the operator's data;
 *  - the playbook's name and summary, from its manifest;
 *  - the MCP servers' names, labels, URLs and hosts, packages and versions, setting keys, variable
 *    names and the credential prefix, the tools a check listed and each check step's evidence:
 *    data the registry stores and the server reports, shown verbatim;
 *  - `HTTP`, the transport a remote server's source line names, and the source kinds `npm` and
 *    `remote`: the registry's own ids for a server's source, shown verbatim on the source chip
 *    the way a package's name is (an id, like the Library sweep's `text`);
 *  - a variable's kind (`secret`), which the Memory tab's row shows as the server names it;
 *  - the playbook's flow and step titles, from its manifest;
 *  - a credential header's preview, `<key>: <prefix>…`;
 *  - the agents' names, ids and badges, from their manifests. */
const DATA = [
  ...[...MCP_PROJECTS.map((p) => p.name), "Dorado"].map(exactly),
  /^(~|\/)[\w./-]*$/,
  exactly(HANDLES),
  ...LEARNED.map((l) => exactly(l.about)),
  exactly(CARD.name),
  exactly(CARD.summary),
  ...CARD.flows.flatMap((f) => [f.title, ...f.steps.map((x) => x.title)]).map(exactly),
  joined([...MCP_DATA, "HTTP", "npm", "remote"]),
  // A credential header as Settings previews it: `<key>: <prefix>…`, the value never shown.
  ...FAKE.servers.flatMap((sv) => sv.settings.map((x) => new RegExp(`^${escape(x.key)}: ${x.kind === "sign_in" ? "Bearer " : x.kind === "credential" ? rawEscape(x.prefix ?? "") : ""}…$`))),
  /^secret$/,
  // An agent's name, alone or first on a launch-defaults line (`Codex · …`, the rest from a catalog).
  joined(AGENT_NAMES),
];

async function instance(page: Page, lang: "en" | "de") {
  // Reverse registration order: the catch-all first (Playwright matches the newest first).
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  // The MCP API, the Variables slice it uses, its projects and the shell's reads.
  await mockMcp(page, FAKE);
  await mockRoster(page);
  await page.route(/\/api\/pulse$/, (r) => r.fulfill({ json: { cards: [], generated_at: 1, window_days: 3 } }));
  await page.route("**/api/missions**", (r) =>
    r.fulfill({ json: { missions: [], total: 0, next_offset: null, facets: { projects: [], states: [] } } }),
  );
  await page.route(/\/api\/automations(\?.*)?$/, (r) =>
    r.fulfill({ json: { automations: [], loop: { enabled: true, owner: true }, limits: {} } }),
  );
  // Projects: the list (counted or not), a project's deployment (none), its artifacts default (its
  // own unset), the memory rows, the discovered folders and the folder the wizard starts in.
  await page.route(/\/api\/projects(\?.*)?$/, (r) => r.fulfill({ json: { projects: ENTITIES } }));
  await page.route("**/api/projects/*/playbook", (r) => {
    const pid = decodeURIComponent(new URL(r.request().url()).pathname.split("/")[3]);
    return r.fulfill({ json: { project_id: pid, state: "none" } });
  });
  await page.route("**/api/artifacts/activation**", (r) =>
    r.fulfill({
      json: { scope: "project", id: PID, mode: null, enabled: true, effective: { mode: "private", source: "default" } },
    }),
  );
  await page.route(/\/api\/memory$/, (r) => r.fulfill({ json: { projects: MEMORY_ROWS } }));
  await page.route(/\/api\/folders(\?.*)?$/, (r) => r.fulfill({ json: { folders: FOLDERS } }));
  await page.route(/\/api\/fs\/dirs(\?.*)?$/, (r) =>
    r.fulfill({
      json: {
        path: "/home/u",
        home: "/home/u",
        dirs: FOLDERS.map((f) => ({ name: f.cwd.split("/").pop(), path: f.cwd })),
      },
    }),
  );
  await page.route(/\/api\/template-variables(\?.*)?$/, (r) => r.fulfill({ json: { variables: [] } }));
  // Playbooks: the library, its one playbook and the fleet read (applied on Beta).
  await page.route("**/api/playbooks**", (r) => {
    const path = new URL(r.request().url()).pathname;
    if (path === "/api/playbooks") return r.fulfill({ json: { playbooks: [CARD], default: null, recovery_total: 0 } });
    if (path === "/api/playbooks/authoring/schema") return r.fulfill({ json: { agents: [] } });
    if (path === `/api/playbooks/${CARD.id}`) return r.fulfill({ json: DETAIL });
    if (path === `/api/playbooks/${CARD.id}/projects`) return r.fulfill({ json: FLEET });
    return r.fulfill({ status: 404, json: { detail: "not mocked" } });
  });
  // Registered last, so it wins over the fakes' own config.
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        ...CONFIG,
        agent_defaults: { default_engine: "claude", bypass: false },
        default_project_id: PID,
        project_roots: ["/home/u"],
        folder_exclusions: ["/home/u/scratch"],
        ui_language: lang,
      },
    }),
  );
}

const visibleText = (page: Page, text: string) =>
  page.getByText(text, { exact: true }).filter({ visible: true }).first();

/** The project page on one tab: its title, that tab chosen, and what the tab reads. */
function projectScreen(tab: ProjectTab, name: string, ready: (page: Page) => Promise<void>) {
  return {
    name: `a project's ${name} tab`,
    path: projectPath(PID, tab),
    ready: async (page: Page) => {
      await expect(page.locator("#project-h")).toHaveText(ATLAS.name);
      await expect(page.locator(`[role=tab][id$="-tab-${tab}"]`)).toHaveAttribute("aria-selected", "true");
      await ready(page);
    },
  };
}

/** One MCP server's page on one tab. */
function serverScreen(tab: "overview" | "projects" | "settings" | "activity", name: string, ready: (page: Page) => Promise<void>) {
  return {
    name: `an MCP server's ${name} tab`,
    path: `${mcpServerPath(TRACKER.id)}${tab === "overview" ? "" : `?tab=${tab}`}`,
    ready: async (page: Page) => {
      await expect(page.getByTestId("mcp-server-page")).toHaveAttribute("data-server", TRACKER.name);
      await ready(page);
    },
  };
}

const SCREENS: { name: string; path: string; ready: (page: Page) => Promise<void> }[] = [
  {
    name: "HQ → Projects",
    path: PROJECTS_PATH,
    ready: async (page) => {
      await expect(page.getByTestId("project-row")).toHaveCount(3);
      await expect(page.getByTestId("project-row").filter({ hasText: BETA.name })).toContainText(CARD.name);
      await expect(page.getByTestId("projects-archived")).toBeVisible();
    },
  },
  {
    name: "the Projects index's Folders tab",
    path: PROJECTS_FOLDERS_PATH,
    ready: async (page) => {
      await expect(page.locator("#discovery-h")).toBeVisible();
      await expect(visibleText(page, "~/loose")).toBeVisible();
    },
  },
  projectScreen("general", "General", async (page) => {
    await expect(page.getByTestId("project-routing")).toBeVisible();
    await expect(visibleText(page, LEARNED[0].about)).toBeVisible();
  }),
  projectScreen("defaults", "Session defaults", async (page) => {
    await expect(page.getByTestId("project-session-defaults")).toBeVisible();
    await expect(page.getByTestId("project-artifacts-default")).toBeVisible();
  }),
  projectScreen("playbook", "Playbook", async (page) => {
    await expect(page.getByTestId("project-playbook-tab")).toBeVisible();
    await expect(page.getByRole("radio", { name: new RegExp(CARD.name) })).toBeAttached();
  }),
  projectScreen("memory", "Memory & equipment", async (page) => {
    await expect(page.getByTestId("project-memory-switch")).toBeVisible();
    // A bound variable's row: its name, then its kind's stamp, in one line.
    await expect(page.locator("li", { hasText: FAKE.variables[0].name }).filter({ visible: true }).first()).toBeVisible();
  }),
  {
    name: "the New project wizard",
    path: NEW_PROJECT_PATH,
    ready: async (page) => {
      await expect(page.locator("#wizard-step-heading")).toBeVisible();
      await expect(page.getByTestId("np-more")).toBeVisible();
    },
  },
  {
    name: "Library → MCP servers",
    path: MCP_PATH,
    ready: async (page) => {
      await expect(page.getByTestId("mcp-row")).toHaveCount(FAKE.servers.length);
    },
  },
  serverScreen("overview", "Overview", async (page) => {
    await expect(page.getByTestId("mcp-tools")).toBeVisible();
    await expect(page.getByTestId("mcp-overview-source")).toBeVisible();
  }),
  serverScreen("projects", "Projects", async (page) => {
    await expect(page.getByTestId("mcp-project-row")).toHaveCount(MCP_PROJECTS.length);
  }),
  serverScreen("settings", "Settings", async (page) => {
    await expect(page.getByTestId("mcp-source-panel")).toBeVisible();
  }),
  serverScreen("activity", "Activity", async (page) => {
    await expect(page.getByTestId("mcp-activity")).toBeVisible();
  }),
  {
    name: "the MCP setup wizard",
    path: MCP_NEW_PATH,
    ready: async (page) => {
      await expect(page.getByTestId("mcp-step-source")).toBeVisible();
      await expect(page.getByTestId("mcp-source-kinds")).toBeVisible();
    },
  },
];

for (const screen of SCREENS) {
  test(`${screen.name}: in en-XA every message comes from a catalog and nothing is cut`, async ({ page }) => {
    await usePseudoLocale(page);
    await instance(page, "en");
    await page.goto(screen.path);
    await screen.ready(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
    await page.waitForTimeout(500);
    expect(await findUntranslated(page, "body", DATA), "plain English on screen").toEqual([]);
    expect(await findOverflow(page), "cut or spilling text").toEqual([]);
  });

  test(`${screen.name}: in German nothing is cut`, async ({ page }) => {
    await instance(page, "de");
    await page.goto(screen.path);
    await screen.ready(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await page.waitForTimeout(500);
    expect(await findOverflow(page), "cut or spilling text").toEqual([]);
  });
}
